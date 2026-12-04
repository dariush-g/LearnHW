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
 * them, and stdout so far. JDK collections are summarized at a macro level
 * (a list holds references to its elements); their internals are never
 * emitted.
 */
public class Tracer {
    static final String[] EXCLUDES = {"java.*", "javax.*", "jdk.*", "sun.*", "com.sun.*", "JvmTraceRunner"};
    static final int MAX_STEPS = 2000;
    static final int MAX_OBJECTS = 300;
    static final int MAX_ELEMENTS = 100;
    /** Printed output kept per trace; past this the rest is dropped (stdout repeats in every step). */
    static final int MAX_OUTPUT = 8_000;

    public static void main(String[] args) throws Exception {
        if (args.length != 4) {
            System.err.println("usage: Tracer <MainClass> <classpath> <source.java> <out.json|->");
            System.exit(2);
        }
        String json = trace(args[0], args[1], Files.readString(Path.of(args[2])), 0, "");
        if (args[3].equals("-")) System.out.print(json);
        else Files.writeString(Path.of(args[3]), json);
    }

    /**
     * Trace one compiled program and return the trace JSON.
     *
     * @param timeLimitMs stop the program after this long (0: no limit); the steps so far are kept
     * @param jvmOptions  extra options for the traced JVM, such as -Xmx128m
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
        String stdout;
        String returnValueJson; // null unless event == "return"
        String exceptionJson;   // null unless event == "exception"
    }

    // ------------------------------------------------------------ JDI loop

    void run(String classpath) throws Exception {
        LaunchingConnector conn = Bootstrap.virtualMachineManager().defaultConnector();
        Map<String, Connector.Argument> a = conn.defaultArguments();
        a.get("main").setValue("JvmTraceRunner " + mainClass);
        a.get("options").setValue((jvmOptions.isBlank() ? "" : jvmOptions + " ") + "-cp " + classpath);
        VirtualMachine vm = conn.launch(a);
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

        vm.resume();
        EventQueue q = vm.eventQueue();
        try {
            loop:
            while (true) {
                EventSet set = q.remove();
                for (Event e : set) {
                    if (e instanceof VMDeathEvent || e instanceof VMDisconnectEvent) {
                        break loop;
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
        s.heapJson = heap.drainToJson();

        // Returning from a call re-steps the caller's line; drop it when nothing changed.
        if (!steps.isEmpty() && sameState(steps.get(steps.size() - 1), s)) return;

        // A void method's final step and its exit event land on the same
        // location; fold them into one "return" step.
        if ("return".equals(event) && !steps.isEmpty()) {
            Step prev = steps.get(steps.size() - 1);
            if (prev.line == s.line && prev.depth == s.depth && prev.methodKey.equals(s.methodKey)) {
                steps.set(steps.size() - 1, s);
                return;
            }
        }
        steps.add(s);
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

    /** Collects objects reachable from the roots encoded during one snapshot. */
    final class Heap {
        final Map<Long, ObjectReference> pending = new LinkedHashMap<>();
        final Map<Long, String> done = new LinkedHashMap<>();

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

        String drainToJson() {
            while (!pending.isEmpty()) {
                var it = pending.entrySet().iterator();
                var e = it.next();
                it.remove();
                done.put(e.getKey(), null); // reserve so cycles terminate
                done.put(e.getKey(), objectJson(e.getValue()));
            }
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (var e : done.entrySet()) {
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
            sb.append(",\"heap\":").append(s.heapJson);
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
