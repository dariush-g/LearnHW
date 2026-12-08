import com.sun.jdi.*;
import com.sun.jdi.connect.Connector;
import com.sun.jdi.connect.LaunchingConnector;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/**
 * Records a step-by-step memory trace of a Java program using JDI.
 *
 * Usage: Tracer <MainClass> <classpath> <source.java> <out.json|->
 *
 * The classpath must contain both the compiled example (built with -g) and
 * JvmTraceRunner. At every executed source line in user code the tracer
 * records the user-visible stack frames and locals, the heap reachable from
 * them and from user classes' static fields, and stdout so far. JDK
 * collections are summarized at a macro level (a list holds references to
 * its elements); their internals are never emitted.
 *
 * Garbage collection is the real JVM's: objects that nothing reaches any more
 * are kept in the step as garbage until the JVM actually frees them, which the
 * tracer learns from JDI (ObjectReference.isCollected) and the JVM's own GC
 * log. The traced JVM always uses the Serial collector, so a trace looks the
 * same on any machine.
 */
public class Tracer {
    static final String[] EXCLUDES = {"java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*", "JvmTraceRunner"};
    static final int MAX_STEPS = 2000;
    static final int MAX_OBJECTS = 300;
    static final int MAX_ELEMENTS = 100;
    /** Unreachable objects drawn per step, newest first; older ones are only counted. */
    static final int MAX_GARBAGE = 60;
    /** Printed output kept per trace; past this the rest is dropped (stdout repeats in every step). */
    static final int MAX_OUTPUT = 8_000;

    public static void main(String[] args) throws Exception {
        if (args.length != 4) {
            System.err.println("usage: Tracer <MainClass> <classpath> <source.java> <out.json|->");
            System.exit(2);
        }
        // Same heap size as the trace server, so the GC log reads alike.
        String json = trace(args[0], args[1], Files.readString(Path.of(args[2])), 0, "-Xmx128m");
        if (args[3].equals("-")) System.out.print(json);
        else Files.writeString(Path.of(args[3]), json);
    }

    /**
     * Trace one compiled program and return the trace JSON.
     *
     * @param timeLimitMs stop the program after this long (0: no limit); the steps so far are kept
     * @param jvmOptions  extra options for the traced JVM, such as -Xmx128m (not a GC choice: Serial is set here)
     */
    static String trace(String mainClass, String classpath, String source, long timeLimitMs, String jvmOptions) throws Exception {
        implicitClass = source.contains("void main(") && !source.matches("(?s).*\\bclass\\s+" + mainClass + "\\b.*")
                ? mainClass
                : "";
        Tracer t = new Tracer(mainClass);
        t.timeLimitMs = timeLimitMs;
        t.jvmOptions = jvmOptions;
        t.run(classpath);
        System.err.println("traced " + mainClass + ": " + t.steps.size() + " steps" + (t.truncated != null ? " (stopped: " + t.truncated + ")" : ""));
        return t.toJson(source);
    }

    // ---------------------------------------------------------------- state

    final String mainClass;
    final List<Step> steps = new ArrayList<>();
    final ByteArrayOutputStream stdout = new ByteArrayOutputStream();
    final ByteArrayOutputStream stderr = new ByteArrayOutputStream();
    Process process;
    StepRequest stepRequest;
    MethodExitRequest exitRequest;
    String uncaught;
    /** Why tracing stopped early: "steps" (step limit) or "time" (time limit). Null if the program finished. */
    volatile String truncated;
    long timeLimitMs;
    String jvmOptions = "";
    /** User classes as they load; their static fields are GC roots. */
    final List<ReferenceType> userClasses = new ArrayList<>();
    /** Every object seen so far that the JVM has not freed yet. */
    final Map<Long, ObjectReference> tracked = new LinkedHashMap<>();
    /** The traced JVM's GC log (-Xlog:gc), read as it grows. */
    Path gcLog;
    long gcLogRead;
    /** Collections seen since the last recorded step, attached to the next one. */
    final List<String> pendingGcLog = new ArrayList<>();
    final List<Long> pendingCollected = new ArrayList<>();

    Tracer(String mainClass) {
        this.mainClass = mainClass;
    }

    static final class Step {
        String event;          // "line" | "return" | "exception"
        int line;
        int depth;
        String methodKey;
        String framesJson;
        String heapJson;
        String staticsJson;     // null if no user class has static fields
        String garbageJson;     // null if nothing is unreachable
        int garbageMore;        // unreachable objects not drawn
        List<String> gcLog = new ArrayList<>();
        List<Long> collected = new ArrayList<>();
        String stdout;
        String returnValueJson; // null unless event == "return"
        String exceptionJson;   // null unless event == "exception"
    }

    // ------------------------------------------------------------ JDI loop

    void run(String classpath) throws Exception {
        LaunchingConnector conn = Bootstrap.virtualMachineManager().defaultConnector();
        Map<String, Connector.Argument> a = conn.defaultArguments();
        a.get("main").setValue("JvmTraceRunner " + mainClass);
        gcLog = Files.createTempFile("gc", ".log");
        String gc = "-XX:+UseSerialGC -Xlog:gc:file=" + gcLog + ":none";
        a.get("options").setValue((jvmOptions.isBlank() ? "" : jvmOptions + " ") + gc + " -cp " + classpath);
        VirtualMachine vm;
        try {
            vm = conn.launch(a);
        } catch (Exception e) {
            Files.deleteIfExists(gcLog);
            throw e;
        }
        process = vm.process();

        // A program that never reaches a new line (a long sleep, waiting for
        // input, a loop inside the JDK) sends no events; stop it on a clock.
        Timer watchdog = new Timer("trace-watchdog", true);
        if (timeLimitMs > 0) {
            watchdog.schedule(new TimerTask() {
                @Override public void run() {
                    truncated = "time";
                    try { vm.exit(1); } catch (Exception ignored) { process.destroyForcibly(); }
                }
            }, timeLimitMs);
        }

        EventRequestManager erm = vm.eventRequestManager();

        // Arm stepping when the example's main is entered.
        MethodEntryRequest entry = erm.createMethodEntryRequest();
        entry.addClassFilter(mainClass);
        entry.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
        entry.enable();

        // Remember user classes as they load, for their static fields.
        ClassPrepareRequest prepare = erm.createClassPrepareRequest();
        for (String ex : EXCLUDES) prepare.addClassExclusionFilter(ex);
        prepare.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
        prepare.enable();

        vm.resume();
        EventQueue q = vm.eventQueue();
        try {
            loop:
            while (true) {
                EventSet set = q.remove();
                for (Event e : set) {
                    if (e instanceof VMDeathEvent || e instanceof VMDisconnectEvent) {
                        break loop;
                    } else if (e instanceof ClassPrepareEvent cp) {
                        if (isUserType(cp.referenceType().name())) userClasses.add(cp.referenceType());
                    } else if (e instanceof MethodEntryEvent me) {
                        if (stepRequest == null && me.method().name().equals("main")) {
                            entry.disable();
                            arm(erm, me.thread());
                            record(me.thread(), "line", null, null);
                        }
                    } else if (e instanceof StepEvent se) {
                        record(se.thread(), "line", null, null);
                    } else if (e instanceof MethodExitEvent mx) {
                        record(mx.thread(), "return", mx.returnValue(), null);
                    } else if (e instanceof ExceptionEvent ee) {
                        if (uncaught == null && escapesUserCode(ee)) {
                            uncaught = ee.exception().referenceType().name();
                            record(ee.thread(), "exception", null, ee.exception());
                        }
                    }
                    if (steps.size() >= MAX_STEPS) {
                        truncated = "steps";
                        vm.exit(1);
                        break loop;
                    }
                }
                set.resume();
            }
        } catch (VMDisconnectedException ignored) {
            // target finished
        }
        watchdog.cancel();
        process.waitFor();
        Files.deleteIfExists(gcLog);
        drain();
        if (!steps.isEmpty()) {
            steps.get(steps.size() - 1).stdout = stdout.toString(StandardCharsets.UTF_8);
        }
    }

    void arm(EventRequestManager erm, ThreadReference thread) {
        stepRequest = erm.createStepRequest(thread, StepRequest.STEP_LINE, StepRequest.STEP_INTO);
        for (String ex : EXCLUDES) stepRequest.addClassExclusionFilter(ex);
        stepRequest.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
        stepRequest.enable();

        exitRequest = erm.createMethodExitRequest();
        for (String ex : EXCLUDES) exitRequest.addClassExclusionFilter(ex);
        exitRequest.addThreadFilter(thread);
        exitRequest.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
        exitRequest.enable();

        // Caught + uncaught: the runner invokes main reflectively, so an
        // exception escaping main counts as "caught" by the JDK reflection
        // code. escapesUserCode() sorts that out.
        ExceptionRequest exReq = erm.createExceptionRequest(null, true, true);
        exReq.addThreadFilter(thread);
        exReq.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
        exReq.enable();
    }

    /** True if the exception will be caught below every user frame (or not at all). */
    static boolean escapesUserCode(ExceptionEvent ee) {
        try {
            List<StackFrame> frames = ee.thread().frames();
            int bottomUser = -1;
            for (int i = 0; i < frames.size(); i++) {
                if (isUserType(frames.get(i).location().declaringType().name())) bottomUser = i;
            }
            if (bottomUser < 0) return false;
            Location c = ee.catchLocation();
            if (c == null) return true;
            for (int i = 0; i < frames.size(); i++) {
                if (frames.get(i).location().method().equals(c.method())) return i > bottomUser;
            }
            return true;
        } catch (IncompatibleThreadStateException e) {
            return false;
        }
    }

    void drain() {
        try {
            drain(process.getInputStream(), stdout);
            drain(process.getErrorStream(), stderr);
        } catch (IOException ignored) {
        }
    }

    /** Read what is waiting without blocking. Past MAX_OUTPUT it is read and dropped, so the program never stalls on a full pipe. */
    static void drain(InputStream in, ByteArrayOutputStream out) throws IOException {
        byte[] buf = new byte[4096];
        int n;
        while (in.available() > 0 && (n = in.read(buf, 0, Math.min(buf.length, in.available()))) > 0) {
            int room = MAX_OUTPUT - out.size();
            if (room > 0) out.write(buf, 0, Math.min(n, room));
        }
    }

    // ----------------------------------------------------------- snapshots

    void record(ThreadReference thread, String event, Value returnValue, ObjectReference exception) {
        drain();
        List<StackFrame> all;
        try {
            all = thread.frames();
        } catch (IncompatibleThreadStateException e) {
            return;
        }
        List<StackFrame> user = new ArrayList<>();
        for (StackFrame f : all) {
            if (isUserType(f.location().declaringType().name())) user.add(f);
        }
        if (user.isEmpty()) return;
        // Steps inside one-line constructors (incl. implicit record ones) are noise.
        if (!"exception".equals(event) && isOneLineConstructor(user.get(0).location().method())) return;
        Collections.reverse(user); // bottom (main) first

        Heap heap = new Heap();
        StringBuilder frames = new StringBuilder("[");
        for (int i = 0; i < user.size(); i++) {
            if (i > 0) frames.append(',');
            frames.append(frameJson(user.get(i), heap));
        }
        frames.append(']');
        String statics = staticsJson(heap);

        StackFrame top = user.get(user.size() - 1);
        Step s = new Step();
        s.event = event;
        s.line = top.location().lineNumber();
        s.depth = user.size();
        s.methodKey = top.location().method().toString();
        s.framesJson = frames.toString();
        s.stdout = stdout.toString(StandardCharsets.UTF_8);
        if ("return".equals(event) && returnValue != null && !(returnValue instanceof VoidValue)) {
            s.returnValueJson = "{" + heap.encodeField(returnValue) + "}";
        }
        if (exception != null) {
            s.exceptionJson = "{\"type\":" + str(exception.referenceType().name()) + ",\"ref\":" + heap.encode(exception) + "}";
        }
        s.staticsJson = statics;

        // Everything the roots reach is live; the rest of what we have seen is
        // garbage until the JVM frees it.
        heap.drain();
        Set<Long> live = new HashSet<>(heap.done.keySet());
        collectGarbage(live);
        List<Long> unreachable = new ArrayList<>();
        for (Long id : tracked.keySet()) if (!live.contains(id)) unreachable.add(id);
        int from = Math.max(0, unreachable.size() - MAX_GARBAGE);
        s.garbageMore = from;
        for (Long id : unreachable.subList(from, unreachable.size())) heap.enqueue(tracked.get(id));
        heap.drain();
        for (Long id : heap.collected) {
            tracked.remove(id);
            pendingCollected.add(id);
        }
        tracked.putAll(heap.refs);
        s.heapJson = heap.toJson(live::contains);
        String garbage = heap.toJson(id -> !live.contains(id));
        s.garbageJson = garbage.equals("{}") ? null : garbage;
        s.gcLog.addAll(pendingGcLog);
        s.collected.addAll(pendingCollected);

        // Returning from a call re-steps the caller's line; drop it when nothing changed.
        if (!steps.isEmpty() && sameState(steps.get(steps.size() - 1), s)) return;

        pendingGcLog.clear();
        pendingCollected.clear();

        // A void method's final step and its exit event land on the same
        // location; fold them into one "return" step.
        if ("return".equals(event) && !steps.isEmpty()) {
            Step prev = steps.get(steps.size() - 1);
            if (prev.line == s.line && prev.depth == s.depth && prev.methodKey.equals(s.methodKey)) {
                s.gcLog.addAll(0, prev.gcLog);
                s.collected.addAll(0, prev.collected);
                steps.set(steps.size() - 1, s);
                return;
            }
        }
        steps.add(s);
    }

    /**
     * If the JVM has collected since the last look, note which of the
     * objects seen so far it freed. Nothing is freed without a collection,
     * and every collection is logged, so the (per-object) check only runs
     * after a new log line.
     */
    void collectGarbage(Set<Long> live) {
        List<String> lines = readGcLog();
        if (lines.isEmpty()) return;
        pendingGcLog.addAll(lines);
        for (var it = tracked.entrySet().iterator(); it.hasNext(); ) {
            var e = it.next();
            if (!live.contains(e.getKey()) && e.getValue().isCollected()) {
                it.remove();
                pendingCollected.add(e.getKey());
            }
        }
    }

    /** New complete lines of the GC log, without the "Using Serial" banner. */
    List<String> readGcLog() {
        List<String> out = new ArrayList<>();
        try {
            byte[] all = Files.readAllBytes(gcLog);
            int end = all.length;
            while (end > gcLogRead && all[end - 1] != '\n') end--;
            if (end <= gcLogRead) return out;
            String text = new String(all, (int) gcLogRead, (int) (end - gcLogRead), StandardCharsets.UTF_8);
            gcLogRead = end;
            for (String line : text.split("\n")) {
                if (line.startsWith("GC(")) out.add(line.strip());
            }
        } catch (IOException ignored) {
            // no log: collections still show up as freed objects at the next one we can see
        }
        return out;
    }

    /** User classes' static fields, which keep what they point to alive. Null if there are none. */
    String staticsJson(Heap heap) {
        StringBuilder sb = new StringBuilder("[");
        boolean first = true;
        for (ReferenceType rt : userClasses) {
            if (!rt.isInitialized()) continue;
            for (Field fld : rt.fields()) {
                if (!fld.isStatic() || fld.isSynthetic()) continue;
                if (!first) sb.append(',');
                first = false;
                sb.append("{\"class\":").append(str(prettyClass(rt.name())));
                sb.append(",\"name\":").append(str(fld.name()));
                sb.append(",\"type\":").append(str(fieldType(fld)));
                sb.append(',').append(heap.encodeField(rt.getValue(fld))).append('}');
            }
        }
        return first ? null : sb.append(']').toString();
    }

    static boolean isOneLineConstructor(Method m) {
        if (!m.isConstructor()) return false;
        try {
            return m.allLineLocations().stream().map(Location::lineNumber).distinct().count() <= 1;
        } catch (AbsentInformationException e) {
            return true;
        }
    }

    static boolean sameState(Step a, Step b) {
        return a.event.equals(b.event) && b.event.equals("line") && a.line == b.line
                && a.framesJson.equals(b.framesJson) && a.heapJson.equals(b.heapJson)
                && Objects.equals(a.staticsJson, b.staticsJson) && Objects.equals(a.garbageJson, b.garbageJson)
                && a.garbageMore == b.garbageMore && b.gcLog.isEmpty() && b.collected.isEmpty()
                && a.stdout.equals(b.stdout);
    }

    String frameJson(StackFrame f, Heap heap) {
        Location loc = f.location();
        Method m = loc.method();
        StringBuilder sb = new StringBuilder("{");
        sb.append("\"method\":").append(str(m.name()));
        sb.append(",\"class\":").append(str(prettyClass(loc.declaringType().name())));
        sb.append(",\"line\":").append(loc.lineNumber());

        ObjectReference self = f.thisObject();
        if (self != null && showThis(self)) {
            sb.append(",\"this\":").append(heap.encode(self));
        }

        sb.append(",\"locals\":[");
        try {
            List<LocalVariable> vars = f.visibleVariables();
            Map<LocalVariable, Value> values = f.getValues(vars);
            boolean first = true;
            for (LocalVariable v : vars) {
                if (!first) sb.append(',');
                first = false;
                sb.append("{\"name\":").append(str(v.name()));
                sb.append(",\"type\":").append(str(localType(v)));
                sb.append(',').append(heap.encodeField(values.get(v)));
                sb.append('}');
            }
        } catch (AbsentInformationException e) {
            // compiled without -g; no locals available
        }
        sb.append("]}");
        return sb.toString();
    }

    /** Hide the implicit-class instance unless it actually carries state. */
    boolean showThis(ObjectReference self) {
        if (!self.referenceType().name().equals(mainClass)) return true;
        for (Field fld : self.referenceType().allFields()) {
            if (!fld.isStatic()) return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- heap

    /** Collects objects reachable from the roots encoded during one snapshot (and, after, the garbage). */
    final class Heap {
        final Map<Long, ObjectReference> pending = new LinkedHashMap<>();
        final Map<Long, String> done = new LinkedHashMap<>();
        final Map<Long, ObjectReference> refs = new LinkedHashMap<>();
        /** Freed while being read: only possible for garbage, since the program's thread is paused. */
        final List<Long> collected = new ArrayList<>();

        /** Add an object to encode regardless of the object limit (garbage has its own). */
        void enqueue(ObjectReference o) {
            if (!done.containsKey(o.uniqueID())) pending.putIfAbsent(o.uniqueID(), o);
        }

        /** Encodes a value as a JSON value: a primitive literal string, a ref id, or null. */
        String encode(Value v) {
            if (v == null) return "null";
            if (v instanceof ObjectReference o) {
                if (!done.containsKey(o.uniqueID()) && done.size() + pending.size() < MAX_OBJECTS) {
                    pending.putIfAbsent(o.uniqueID(), o);
                }
                return Long.toString(o.uniqueID());
            }
            return str(primitive((PrimitiveValue) v));
        }

        /** Encodes a value as JSON members: "value":"10" or "ref":17 / "ref":null. */
        String encodeField(Value v) {
            if (v == null || v instanceof ObjectReference) return "\"ref\":" + encode(v);
            return "\"value\":" + encode(v);
        }

        void drain() {
            while (!pending.isEmpty()) {
                var it = pending.entrySet().iterator();
                var e = it.next();
                it.remove();
                done.put(e.getKey(), null); // reserve so cycles terminate
                try {
                    done.put(e.getKey(), objectJson(e.getValue()));
                    refs.put(e.getKey(), e.getValue());
                } catch (ObjectCollectedException gone) {
                    done.remove(e.getKey());
                    collected.add(e.getKey());
                }
            }
        }

        String toJson(java.util.function.LongPredicate include) {
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (var e : done.entrySet()) {
                if (!include.test(e.getKey())) continue;
                if (!first) sb.append(',');
                first = false;
                sb.append('"').append(e.getKey()).append("\":").append(e.getValue());
            }
            return sb.append('}').toString();
        }

        String objectJson(ObjectReference o) {
            String cls = o.referenceType().name();
            StringBuilder sb = new StringBuilder("{");
            sb.append("\"type\":").append(str(prettyClass(cls)));

            if (o instanceof StringReference s) {
                return sb.append(",\"kind\":\"string\",\"value\":").append(str(s.value())).append('}').toString();
            }
            if (o instanceof ArrayReference arr) {
                sb.append(",\"kind\":\"array\",\"length\":").append(arr.length()).append(",\"elements\":");
                int n = Math.min(arr.length(), MAX_ELEMENTS);
                return sb.append(elements(arr.getValues(0, n))).append('}').toString();
            }

            switch (cls) {
                case "java.lang.Integer", "java.lang.Long", "java.lang.Short", "java.lang.Byte",
                     "java.lang.Character", "java.lang.Boolean", "java.lang.Float", "java.lang.Double" -> {
                    return sb.append(",\"kind\":\"boxed\",").append(encodeField(field(o, "value"))).append('}').toString();
                }
                case "java.lang.StringBuilder", "java.lang.StringBuffer" -> {
                    return sb.append(",\"kind\":\"string\",\"mutable\":true,\"value\":").append(str(builderText(o))).append('}').toString();
                }
                case "java.util.ArrayList" -> {
                    return list(sb, arrayPrefix(field(o, "elementData"), intField(o, "size")));
                }
                case "java.util.Vector", "java.util.Stack" -> {
                    return list(sb, arrayPrefix(field(o, "elementData"), intField(o, "elementCount")));
                }
                case "java.util.Arrays$ArrayList" -> {
                    ArrayReference a = (ArrayReference) field(o, "a");
                    return list(sb, arrayPrefix(a, a == null ? 0 : a.length()));
                }
                case "java.util.ImmutableCollections$ListN" -> {
                    ArrayReference a = (ArrayReference) field(o, "elements");
                    return list(sb, arrayPrefix(a, a == null ? 0 : a.length()));
                }
                case "java.util.LinkedList" -> {
                    return list(sb, linked(field(o, "first"), "next", "item"));
                }
                case "java.util.ArrayDeque" -> {
                    return list(sb, deque(o));
                }
                case "java.util.HashMap", "java.util.LinkedHashMap" -> {
                    return map(sb, hashEntries(o));
                }
                case "java.util.TreeMap" -> {
                    List<Value[]> out = new ArrayList<>();
                    treeEntries((ObjectReference) field(o, "root"), out);
                    return map(sb, out);
                }
                case "java.util.HashSet", "java.util.LinkedHashSet" -> {
                    List<Value> keys = new ArrayList<>();
                    for (Value[] kv : hashEntries((ObjectReference) field(o, "map"))) keys.add(kv[0]);
                    return sb.append(",\"kind\":\"set\",\"elements\":").append(elements(keys)).append('}').toString();
                }
                case "java.util.TreeSet" -> {
                    ObjectReference m = (ObjectReference) field(o, "m");
                    List<Value[]> out = new ArrayList<>();
                    if (m != null && m.referenceType().name().equals("java.util.TreeMap")) {
                        treeEntries((ObjectReference) field(m, "root"), out);
                    }
                    List<Value> keys = new ArrayList<>();
                    for (Value[] kv : out) keys.add(kv[0]);
                    return sb.append(",\"kind\":\"set\",\"elements\":").append(elements(keys)).append('}').toString();
                }
                default -> {
                }
            }

            if (!isUserType(cls)) {
                // Some other JDK class: show it as a box without its internals.
                return sb.append(",\"kind\":\"opaque\"}").toString();
            }

            sb.append(",\"kind\":\"object\",\"fields\":[");
            boolean first = true;
            for (Field fld : o.referenceType().allFields()) {
                if (fld.isStatic() || fld.isSynthetic()) continue;
                if (!first) sb.append(',');
                first = false;
                sb.append("{\"name\":").append(str(fld.name()));
                sb.append(",\"type\":").append(str(fieldType(fld)));
                sb.append(',').append(encodeField(o.getValue(fld))).append('}');
            }
            return sb.append("]}").toString();
        }

        String list(StringBuilder sb, List<Value> items) {
            return sb.append(",\"kind\":\"list\",\"elements\":").append(elements(items)).append('}').toString();
        }

        String map(StringBuilder sb, List<Value[]> entries) {
            sb.append(",\"kind\":\"map\",\"entries\":[");
            for (int i = 0; i < entries.size() && i < MAX_ELEMENTS; i++) {
                if (i > 0) sb.append(',');
                sb.append("{\"key\":{").append(encodeField(entries.get(i)[0]))
                  .append("},\"value\":{").append(encodeField(entries.get(i)[1])).append("}}");
            }
            return sb.append("]}").toString();
        }

        String elements(List<? extends Value> items) {
            StringBuilder sb = new StringBuilder("[");
            for (int i = 0; i < items.size() && i < MAX_ELEMENTS; i++) {
                if (i > 0) sb.append(',');
                sb.append('{').append(encodeField(items.get(i))).append('}');
            }
            return sb.append(']').toString();
        }
    }

    // ------------------------------------------- JDK collection internals

    static Value field(ObjectReference o, String name) {
        if (o == null) return null;
        Field f = o.referenceType().fieldByName(name);
        return f == null ? null : o.getValue(f);
    }

    static int intField(ObjectReference o, String name) {
        Value v = field(o, name);
        return v instanceof PrimitiveValue p ? p.intValue() : 0;
    }

    static List<Value> arrayPrefix(Value array, int size) {
        if (!(array instanceof ArrayReference a) || size <= 0) return List.of();
        return a.getValues(0, Math.min(size, Math.min(a.length(), MAX_ELEMENTS)));
    }

    static List<Value> linked(Value node, String nextName, String itemName) {
        List<Value> out = new ArrayList<>();
        while (node instanceof ObjectReference n && out.size() < MAX_ELEMENTS) {
            out.add(field(n, itemName));
            node = field(n, nextName);
        }
        return out;
    }

    static List<Value> deque(ObjectReference o) {
        ArrayReference es = (ArrayReference) field(o, "elements");
        int head = intField(o, "head"), tail = intField(o, "tail");
        List<Value> out = new ArrayList<>();
        if (es == null || es.length() == 0) return out;
        for (int i = head; i != tail && out.size() < MAX_ELEMENTS; i = (i + 1) % es.length()) {
            out.add(es.getValue(i));
        }
        return out;
    }

    static List<Value[]> hashEntries(ObjectReference map) {
        List<Value[]> out = new ArrayList<>();
        if (map == null) return out;
        if (map.referenceType().name().equals("java.util.LinkedHashMap")) {
            for (Value n = field(map, "head"); n instanceof ObjectReference e && out.size() < MAX_ELEMENTS; n = field(e, "after")) {
                out.add(new Value[]{field(e, "key"), field(e, "value")});
            }
            return out;
        }
        if (!(field(map, "table") instanceof ArrayReference table)) return out;
        for (Value bucket : table.getValues()) {
            for (Value n = bucket; n instanceof ObjectReference e && out.size() < MAX_ELEMENTS; n = field(e, "next")) {
                out.add(new Value[]{field(e, "key"), field(e, "value")});
            }
        }
        return out;
    }

    static void treeEntries(ObjectReference node, List<Value[]> out) {
        if (node == null || out.size() >= MAX_ELEMENTS) return;
        treeEntries((ObjectReference) field(node, "left"), out);
        out.add(new Value[]{field(node, "key"), field(node, "value")});
        treeEntries((ObjectReference) field(node, "right"), out);
    }

    static String builderText(ObjectReference sb) {
        if (!(field(sb, "value") instanceof ArrayReference bytes)) return "";
        int count = intField(sb, "count");
        Value coderV = field(sb, "coder");
        int coder = coderV instanceof PrimitiveValue p ? p.byteValue() : 0;
        int nBytes = coder == 0 ? count : count * 2;
        byte[] raw = new byte[Math.min(nBytes, bytes.length())];
        List<Value> vals = bytes.getValues(0, raw.length);
        for (int i = 0; i < raw.length; i++) raw[i] = ((ByteValue) vals.get(i)).value();
        // The JDK stores UTF-16 in native (little-endian on supported targets) order.
        return new String(raw, coder == 0 ? StandardCharsets.ISO_8859_1 : StandardCharsets.UTF_16LE);
    }

    // ----------------------------------------------------------- formatting

    static boolean isUserType(String name) {
        return !(name.startsWith("java.") || name.startsWith("javax.") || name.startsWith("jdk.")
                || name.startsWith("sun.") || name.startsWith("com.sun.") || name.equals("JvmTraceRunner"));
    }

    static String primitive(PrimitiveValue v) {
        if (v instanceof CharValue c) return "'" + c.value() + "'";
        if (v instanceof DoubleValue d) return Double.toString(d.value());
        if (v instanceof FloatValue f) return Float.toString(f.value()) + "f";
        if (v instanceof LongValue l) return Long.toString(l.value()) + "L";
        if (v instanceof BooleanValue b) return Boolean.toString(b.value());
        if (v instanceof ByteValue b) return Byte.toString(b.value());
        if (v instanceof ShortValue s) return Short.toString(s.value());
        return Integer.toString(((IntegerValue) v).value());
    }

    static String localType(LocalVariable v) {
        String sig = v.genericSignature() != null ? v.genericSignature() : v.signature();
        return new SigParser(sig).parse();
    }

    static String fieldType(Field f) {
        String sig = f.genericSignature() != null ? f.genericSignature() : f.signature();
        return new SigParser(sig).parse();
    }

    /** Set from main(): the example's top-level class, which is implicit in compact source files. */
    static String implicitClass = "";

    /**
     * java.util.ArrayList -> ArrayList, Outer$Inner -> Outer.Inner. Types nested
     * in the example's implicit class drop that prefix (Basics$Node -> Node).
     */
    static String prettyClass(String name) {
        String simple = name.substring(name.lastIndexOf('.') + 1);
        if (simple.startsWith(implicitClass + "$")) simple = simple.substring(implicitClass.length() + 1);
        return simple.replace('$', '.');
    }

    /** Turns a JVM (generic) type signature into source-like text. */
    static final class SigParser {
        final String s;
        int i;

        SigParser(String s) {
            this.s = s;
        }

        String parse() {
            char c = s.charAt(i++);
            switch (c) {
                case 'B': return "byte";
                case 'C': return "char";
                case 'D': return "double";
                case 'F': return "float";
                case 'I': return "int";
                case 'J': return "long";
                case 'S': return "short";
                case 'Z': return "boolean";
                case 'V': return "void";
                case '[': return parse() + "[]";
                case '*': return "?";
                case '+': return "? extends " + parse();
                case '-': return "? super " + parse();
                case 'T': {
                    int end = s.indexOf(';', i);
                    String name = s.substring(i, end);
                    i = end + 1;
                    return name;
                }
                case 'L': {
                    StringBuilder out = new StringBuilder();
                    int start = i;
                    while (s.charAt(i) != ';' && s.charAt(i) != '<') i++;
                    String path = s.substring(start, i);
                    out.append(prettyClass(path.replace('/', '.')));
                    if (s.charAt(i) == '<') {
                        i++;
                        out.append('<');
                        boolean first = true;
                        while (s.charAt(i) != '>') {
                            if (!first) out.append(", ");
                            first = false;
                            out.append(parse());
                        }
                        i++;
                        out.append('>');
                        // Inner class of a generic outer: Outer<T>.Inner
                        while (s.charAt(i) == '.') {
                            i++;
                            start = i;
                            while (s.charAt(i) != ';' && s.charAt(i) != '<' && s.charAt(i) != '.') i++;
                            out.append('.').append(s, start, i);
                            if (s.charAt(i) == '<') {
                                i++;
                                out.append('<');
                                boolean f2 = true;
                                while (s.charAt(i) != '>') {
                                    if (!f2) out.append(", ");
                                    f2 = false;
                                    out.append(parse());
                                }
                                i++;
                                out.append('>');
                            }
                        }
                    }
                    i++; // ';'
                    return out.toString();
                }
                default:
                    throw new IllegalArgumentException("bad signature " + s);
            }
        }
    }

    // --------------------------------------------------------------- output

    String toJson(String source) {
        StringBuilder sb = new StringBuilder();
        sb.append("{\n  \"example\": ").append(str(mainClass));
        sb.append(",\n  \"source\": ").append(str(source));
        String err = stderr.toString(StandardCharsets.UTF_8);
        if (!err.isEmpty()) sb.append(",\n  \"stderr\": ").append(str(err));
        if (uncaught != null) sb.append(",\n  \"uncaught\": ").append(str(uncaught));
        if (truncated != null) sb.append(",\n  \"truncated\": ").append(str(truncated));
        sb.append(",\n  \"steps\": [");
        for (int i = 0; i < steps.size(); i++) {
            Step s = steps.get(i);
            sb.append(i == 0 ? "\n    " : ",\n    ");
            sb.append("{\"event\":").append(str(s.event));
            sb.append(",\"line\":").append(s.line);
            if (s.returnValueJson != null) sb.append(",\"returnValue\":").append(s.returnValueJson);
            if (s.exceptionJson != null) sb.append(",\"exception\":").append(s.exceptionJson);
            sb.append(",\"stdout\":").append(str(s.stdout));
            sb.append(",\"frames\":").append(s.framesJson);
            if (s.staticsJson != null) sb.append(",\"statics\":").append(s.staticsJson);
            sb.append(",\"heap\":").append(s.heapJson);
            if (s.garbageJson != null) sb.append(",\"garbage\":").append(s.garbageJson);
            if (s.garbageMore > 0) sb.append(",\"garbageMore\":").append(s.garbageMore);
            if (!s.gcLog.isEmpty() || !s.collected.isEmpty()) {
                sb.append(",\"gc\":{\"collected\":").append(s.collected);
                sb.append(",\"log\":[");
                for (int j = 0; j < s.gcLog.size(); j++) sb.append(j > 0 ? "," : "").append(str(s.gcLog.get(j)));
                sb.append("]}");
            }
            sb.append('}');
        }
        sb.append("\n  ]\n}\n");
        return sb.toString();
    }

    static String str(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.append('"').toString();
    }
}
