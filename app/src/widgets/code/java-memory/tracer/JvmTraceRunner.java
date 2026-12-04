import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;

/**
 * Launch shim that runs inside the traced JVM.
 *
 * Replaces System.out with an unbuffered stream so that output reaches the
 * tracer at the step that produced it (the default stream only flushes on
 * newline), then invokes the example's main the way the java launcher does
 * (static or instance, with or without String[] args).
 */
public class JvmTraceRunner {
    public static void main(String[] args) throws Throwable {
        System.setOut(new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8));
        System.setErr(new PrintStream(new FileOutputStream(FileDescriptor.err), true, StandardCharsets.UTF_8));

        Class<?> cls = Class.forName(args[0]);
        Method main = findMain(cls);
        main.setAccessible(true);
        Object target = Modifier.isStatic(main.getModifiers())
                ? null
                : instantiate(cls);
        try {
            if (main.getParameterCount() == 1) {
                main.invoke(target, (Object) new String[0]);
            } else {
                main.invoke(target);
            }
        } catch (java.lang.reflect.InvocationTargetException e) {
            Throwable cause = e.getCause();
            trimToUserFrames(cause);
            throw cause;
        }
    }

    /** Drop the reflection/runner frames below the example's main from the trace. */
    private static void trimToUserFrames(Throwable t) {
        StackTraceElement[] st = t.getStackTrace();
        int end = st.length;
        while (end > 0) {
            String c = st[end - 1].getClassName();
            if (c.startsWith("java.") || c.startsWith("jdk.") || c.equals(JvmTraceRunner.class.getName())) end--;
            else break;
        }
        if (end > 0) t.setStackTrace(java.util.Arrays.copyOf(st, end));
    }

    private static Method findMain(Class<?> cls) throws NoSuchMethodException {
        for (Class<?> c = cls; c != null; c = c.getSuperclass()) {
            try {
                return c.getDeclaredMethod("main", String[].class);
            } catch (NoSuchMethodException ignored) {
            }
            try {
                return c.getDeclaredMethod("main");
            } catch (NoSuchMethodException ignored) {
            }
        }
        throw new NoSuchMethodException("no main method in " + cls.getName());
    }

    private static Object instantiate(Class<?> cls) throws Exception {
        var ctor = cls.getDeclaredConstructor();
        ctor.setAccessible(true);
        return ctor.newInstance();
    }
}
