# The throwaway container that compiles and traces one program.
# Built once; the API starts a fresh, locked-down copy for every run.
FROM eclipse-temurin:25-jdk

WORKDIR /opt/trace
COPY Tracer.java JvmTraceRunner.java Sandbox.java ./
RUN javac -d /opt/trace/bin Tracer.java JvmTraceRunner.java Sandbox.java && rm *.java

# Unprivileged; the API also passes --user, --read-only and a small /tmp.
USER 65534:65534
ENV JAVA_TOOL_OPTIONS="" HOME=/tmp
ENTRYPOINT ["java", "-Xmx256m", "-XX:-UsePerfData", "-cp", "/opt/trace/bin", "Sandbox"]
