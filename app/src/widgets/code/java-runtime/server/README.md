# Java trace server

Backend for the Java Runtime Explorer (the folder above this one).
When a student edits the code and presses **Run**, the page sends the program
here. The server compiles it, runs it on a real JVM under the JDI tracer,
and sends back the step-by-step memory trace the widget draws, including
what the JVM's garbage collector freed and its GC log.

```
api/       Node HTTP API (no dependencies). One request = one throwaway runner container.
runner/    Sandbox (compile + find main) and Tracer (JDI), plus the JDK 25 Docker image.
setup.sh   No-Docker, no-sudo install (bwrap + systemd user service). test.sh checks a running server.
           The widget's committed example traces use the same Tracer (../tracer/gen-traces.sh).
```

## API

`POST /java-trace` with `{"source": "void main() { ... }"}`

| Status | Body |
|---|---|
| 200 | the trace (`../traces/FORMAT.md`); `truncated: "steps" \| "time"` if it was cut short |
| 422 | `{"compileErrors": [{"line", "column", "message"}]}` |
| 400 | `{"error": "..."}`: bad request, no main method, took too long |
| 429 | rate limit hit (per IP) |
| 503 | all run slots and the queue are full |

`GET /health` returns `ok`.

## Run it without Docker or sudo

This needs Linux with `bwrap` (bubblewrap), a systemd user session and Node 18 or later.
Stock Ubuntu has all three.

```sh
cd app/src/widgets/code/java-runtime/server
./setup.sh     # downloads JDK 25 into .jdk/, builds the runner, starts the java-trace user service
./test.sh      # health, a trace, compile errors, the sandbox, the time limit
```

Each run goes through `systemd-run --user --scope`, which caps memory at
512 MB, CPU at one core and tasks at 256. Inside that, `bwrap` gives it no
network, its own process namespace, a private `/tmp`, and read-only `/usr`,
JDK and runner classes. Nothing else is visible: no `/home`, no `/etc`.
`test.sh` checks this from the inside.

- Settings: `java-trace.env` (made on the first setup), then `systemctl --user restart java-trace`
- Logs: `journalctl --user -u java-trace -f`
- Update: `git pull && ./setup.sh`
- Stop: `systemctl --user disable --now java-trace`

If `setup.sh` can't turn on *linger*, the service stops when you log out.
An admin can fix that once with `sudo loginctl enable-linger <you>`.

Without sudo you can't listen on port 443, so HTTPS has to come from in
front: an existing web server on the machine, or a tunnel such as Cloudflare
Tunnel, which runs as a normal user.

### Behind an existing Caddy

Add this inside the server's site block in the Caddyfile (usually
`/etc/caddy/Caddyfile`), above any catch-all `handle`, then run
`sudo systemctl reload caddy`:

```caddy
handle /java-trace* {
	reverse_proxy 127.0.0.1:8787
}
```

Then set these in `java-trace.env` and run `systemctl --user restart java-trace`:

```sh
TRUST_PROXY=1                        # Caddy sets X-Forwarded-For; rate limits use it
ALLOWED_ORIGINS=https://learn.hw.com # only the site may call the API from a browser
```

Check from anywhere: `./test.sh https://<server>/java-trace`.

## Run it with Docker

For a server with Docker and the compose plugin.

```sh
# only this folder is needed; a sparse clone skips the rest of the site
git clone --filter=blob:none --sparse <this repo> classresources
cd classresources && git sparse-checkout set app/src/widgets/code/java-runtime/server
cd app/src/widgets/code/java-runtime/server
docker compose up -d --build
curl -s localhost:8787/health          # ok
```

That serves the API on `127.0.0.1:8787` only. The site is HTTPS, so browsers
will only call the API over HTTPS too. Pick one:

- **The server already has a web server with HTTPS** (nginx, Apache, Caddy):
  proxy a path or subdomain to `http://127.0.0.1:8787`. Example for nginx:

  ```nginx
  location /java-trace {
      proxy_pass http://127.0.0.1:8787;
      proxy_set_header X-Forwarded-For $remote_addr;
      proxy_read_timeout 60s;
      client_max_body_size 64k;
  }
  ```

- **Nothing on ports 80/443 yet:** let the bundled Caddy get a certificate.
  Point a DNS name at the server, then:

  ```sh
  DOMAIN=trace.example.edu docker compose --profile https up -d --build
  ```

Then build the site with the URL in `app/.env`:

```sh
VITE_JAVA_TRACE_URL=https://trace.example.edu/java-trace
```

Without it, the deployed widget still steps through the examples. Its Run
button stays off and says that running code isn't set up.

To update: `git pull && docker compose up -d --build`.

## Settings

Set these in the shell or in a `.env` file next to `docker-compose.yml`.

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_ORIGINS` | `*` | Comma-separated site origins allowed to call the API, e.g. `https://classresources.example.edu` |
| `RATE_PER_MIN` | `12` | Runs per IP per minute |
| `MAX_CONCURRENT` | `3` | Runs at once; up to 12 more wait in a queue |
| `PORT` | `8787` | Local port for the API |
| `HOST` | `127.0.0.1` | Address to listen on; keep it local and let a proxy serve the public side |
| `TRUST_PROXY` | `1` (Docker), `0` (setup.sh) | Trust `X-Forwarded-For` from a proxy in front |
| `DOMAIN` | | Host name for the `https` profile |

## Safety

Anyone who can reach the API can run Java on this machine, so every run is
fenced in. Without Docker, bwrap and systemd do the same job (see above).
With Docker:

- A fresh container per run, removed afterwards. No network (`--network none`),
  read-only filesystem plus a 64 MB `/tmp`, nobody user, all capabilities
  dropped, `no-new-privileges`.
- 512 MB memory, 1 CPU, 256 processes/threads. The traced program gets a 128 MB heap.
- The traced program is stopped after 8 s or 2000 steps. The whole container
  is killed after 25 s. Output is capped at 8 KB, and the reply at 40 MB.
- Source is capped at 20,000 characters. There is a per-IP rate limit and a
  global concurrency limit.

The API container has the host's Docker socket mounted so it can start
runners. Treat that container as having root on the host. It runs only
`api/server.mjs`, which has no dependencies; keep it that way.

Programs can't read input: `Scanner(System.in)` waits until the time limit.

## Local development

No Docker needed. The `local` runner runs Java directly **with no sandbox**,
so use it only on your own machine:

```sh
cd app/src/widgets/code/java-runtime/server
javac -d /tmp/jt runner/*.java
RUNNER=local RUNNER_CLASSPATH=/tmp/jt node api/server.mjs
```

`npm run dev` in `app/` talks to `http://localhost:8787/java-trace` by default.
