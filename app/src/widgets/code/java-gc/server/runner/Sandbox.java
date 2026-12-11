import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.ToolProvider;
import java.io.IOException;
import java.lang.reflect.Method;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * One run for the Java Garbage Collector Visualizer: read a program from stdin, compile
 * it, trace it, and print one JSON object to stdout.
 *
 *   success:        the trace (see the widget's traces/FORMAT.md)
 *   compile errors: {"compileErrors":[{"line":3,"column":5,"message":"..."}]}
 *   anything else:  {"error":"..."}
 *
 * It runs inside a locked-down throwaway container (see ../README.md); this
 * class only adds the limits that need to know about Java: a time limit on
 * the traced program, a heap cap, and the tracer's step and output caps.
 */
public class Sandbox {
    static final int MAX_SOURCE = 20_000;
    static final long TIME_LIMIT_MS = Long.getLong("trace.timeLimitMs", 8_000);
    static final String JVM_OPTIONS = System.getProperty("trace.jvmOptions", "-Xmx128m -Xss1m -XX:-UsePerfData -XX:TieredStopAtLevel=1");

    public static void main(String[] args) throws Exception {
        String source = new String(System.in.readNBytes(MAX_SOURCE * 4 + 1), StandardCharsets.UTF_8);
        if (source.length() > MAX_SOURCE) {
            System.out.print(error("The program is too long (limit " + MAX_SOURCE + " characters)."));
            return;
        }
        if (source.isBlank()) {
            System.out.print(error("There is no code to run."));
            return;
        }

        Path work = Files.createTempDirectory("trace");
        String fileClass = fileClassName(source);
        Path file = work.resolve(fileClass + ".java");
        Files.writeString(file, source);
        Path out = Files.createDirectories(work.resolve("classes"));

        String errors = compile(file, out);
        if (errors != null) {
            System.out.print(errors);
            return;
        }

        String main = findMain(out, fileClass);
        if (main == null) {
            System.out.print(error("No main method found. Add void main() { ... } or public static void main(String[] args)."));
            return;
        }

        String runner = Path.of(Sandbox.class.getProtectionDomain().getCodeSource().getLocation().toURI()).toString();
        System.out.print(Tracer.trace(main, runner + ":" + out, source, TIME_LIMIT_MS, JVM_OPTIONS));
    }

    /** A public top-level type must live in a file of its name; anything else goes in Main.java. */
    static String fileClassName(String source) {
        Matcher m = Pattern.compile("(?m)^public\\s+(?:(?:final|abstract|sealed|non-sealed|strictfp)\\s+)*(?:class|record|enum|interface)\\s+([A-Za-z_$][\\w$]*)")
                .matcher(stripComments(source));
        return m.find() ? m.group(1) : "Main";
    }

    static String stripComments(String s) {
        return s.replaceAll("(?s)/\\*.*?\\*/", " ").replaceAll("//[^\\n]*", "");
    }

    /** Compile with debug info. Returns compile-error JSON, or null on success. */
    static String compile(Path file, Path out) throws IOException {
        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
        try (var files = javac.getStandardFileManager(diags, Locale.ENGLISH, StandardCharsets.UTF_8)) {
            boolean ok = javac.getTask(null, files, diags, List.of("-g", "-d", out.toString(), "-Xlint:none", "-Xmaxerrs", "20"),
                    null, files.getJavaFileObjects(file)).call();
            if (ok) return null;
        }
        List<String> items = new ArrayList<>();
        for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
            if (d.getKind() != Diagnostic.Kind.ERROR) continue;
            items.add("{\"line\":" + Math.max(d.getLineNumber(), 0)
                    + ",\"column\":" + Math.max(d.getColumnNumber(), 0)
                    + ",\"message\":" + Tracer.str(d.getMessage(Locale.ENGLISH)) + "}");
        }
        if (items.isEmpty()) items.add("{\"line\":0,\"column\":0,\"message\":\"The code did not compile.\"}");
        return "{\"compileErrors\":[" + String.join(",", items) + "]}";
    }

    /**
     * The top-level class to run: the file's own class if it has a main,
     * otherwise the first top-level class that does. Classes are loaded
     * without being initialized, so no user code runs here.
     */
    static String findMain(Path out, String fileClass) throws Exception {
        List<String> names = new ArrayList<>();
        try (Stream<Path> files = Files.list(out)) {
            files.map(p -> p.getFileName().toString())
                    .filter(n -> n.endsWith(".class") && !n.contains("$"))
                    .map(n -> n.substring(0, n.length() - ".class".length()))
                    .sorted()
                    .forEach(names::add);
        }
        names.remove(fileClass);
        names.add(0, fileClass);
        try (URLClassLoader loader = new URLClassLoader(new java.net.URL[]{out.toUri().toURL()}, null)) {
            for (String name : names) {
                try {
                    if (hasMain(Class.forName(name, false, loader))) return name;
                } catch (ClassNotFoundException | LinkageError ignored) {
                }
            }
        }
        return null;
    }

    static boolean hasMain(Class<?> cls) {
        for (Method m : cls.getDeclaredMethods()) {
            if (!m.getName().equals("main")) continue;
            Class<?>[] p = m.getParameterTypes();
            if (p.length == 0 || (p.length == 1 && p[0] == String[].class)) return true;
        }
        return false;
    }

    static String error(String message) {
        return "{\"error\":" + Tracer.str(message) + "}";
    }
}
