#!/usr/bin/env bash
# Check the trace server: it answers, it traces, and the sandbox holds.
#   ./test.sh                         # against localhost:8787
#   ./test.sh https://host/java-trace # against a deployed URL
set -uo pipefail
url="${1:-http://localhost:8787/java-trace}"
base="${url%/java-trace}"
fail=0

post() {
  node -e 'process.stdout.write(JSON.stringify({source: require("fs").readFileSync(0, "utf8")}))' \
    | curl -s -X POST "$url" -H 'Content-Type: application/json' --data-binary @-
}
field() { node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    try { const j = JSON.parse(s); const f = process.argv[1];
      console.log(f === "stdout" ? (j.steps?.at(-1)?.stdout ?? JSON.stringify(j)) : f === "errors" ? (j.compileErrors?.length ?? 0) : j[f] ?? "")
    } catch { console.log("NOT JSON: " + s.slice(0, 200)) } })' "$1"; }
check() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1: got [$2], want [$3]"; fail=1; fi; }

check "health" "$(curl -s "$base/health")" "ok"

out=$(printf 'void main() {\n    int x = 2;\n    System.out.print(x * 21);\n}\n' | post | field stdout)
check "traces a program" "$out" "42"

out=$(printf 'void main() {\n    int x = "no";\n}\n' | post | field errors)
check "reports compile errors" "$out" "1"

out=$(cat <<'JAVA' | post | field stdout
void main() throws Exception {
    System.out.print("home:" + new java.io.File("/home").exists());
    System.out.print(" etc:" + new java.io.File("/etc/passwd").exists());
    try (var s = new java.net.Socket()) {
        s.connect(new java.net.InetSocketAddress("1.1.1.1", 53), 2000);
        System.out.print(" net:open");
    } catch (Exception e) {
        System.out.print(" net:blocked");
    }
}
JAVA
)
check "sandbox hides files and network" "$out" "home:false etc:false net:blocked"

out=$(printf 'void main() throws Exception {\n    Thread.sleep(60000);\n}\n' | post | field truncated)
check "stops a program that runs too long" "$out" "time"

exit $fail
