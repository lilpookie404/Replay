# Deploying Replay

Run Replay and Docker on the same Linux server. Only the web proxy is public:

```text
browser -> HTTPS proxy (public :443) -> Replay (127.0.0.1:8000)
                                          -> docker command -> local Unix socket -> Docker daemon
                                                                                     -> offline sandbox
```

## Keeping Docker private

- Replay runs the `docker` command, which talks to the daemon through a local
  Unix socket file. Nothing needs a Docker network port. Do not start the daemon
  with `-H tcp://...`, add a `tcp://` entry to `hosts` in `daemon.json`, or
  proxy the socket. Allow only HTTPS, HTTP for redirects, and SSH through the
  firewall.
- Anyone who can use the socket controls that daemon. With ordinary Docker that
  means root on the server, so prefer
  [rootless Docker](https://docs.docker.com/engine/security/rootless/) under a
  dedicated Replay user. Never mount the socket into a container.
- Rootless Docker silently ignores the sandbox's CPU, memory, and process limits
  unless `docker info` shows `Cgroup Driver: systemd`. The CPU controller usually
  also needs [delegation](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources).
- Run Replay directly on the server, not in a container. It shares temporary
  files with the sandbox, so Replay and the daemon must see the same `/tmp`. Leave
  systemd's `PrivateTmp` off. Hosts without a local Docker daemon cannot run the
  rule checks or historical runs.

## Starting the app

As the Replay user, from the project folder, with `requirements.txt` and
`gunicorn` installed:

```sh
export DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock  # rootless Docker
docker build -t replay-numeric-eval:1 numeric_eval
REPLAY_BEHIND_PROXY=1 gunicorn --workers 1 --threads 8 --bind 127.0.0.1:8000 web_app:app
```

Keep `--workers 1`: the limits below are counted in memory, so every extra
worker or server would add another full allowance. Set `REPLAY_BEHIND_PROXY` in
the service environment, not `.env`, and only behind exactly one proxy. For
nginx, inside the HTTPS `server` block:

```nginx
location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 180s;  # generation and history runs can take over two minutes
}
```

## Limits

| Requests | Per visitor address, hourly | All visitors, hourly | At once |
| --- | --- | --- | --- |
| Generation | 10 | 60 | 2 |
| Rule checks | 300 | 1,500 | 2, shared |
| Historical runs | 30 | 200 | 2, shared |

"Shared" means at most two sandbox containers run at once across all rule checks
and historical runs. Requests over a limit get a 429 response with a readable
error. The values are in `request_limits.py`; each sandbox may use 1 CPU and
512 MB.

Counts reset when the app restarts, and visitors behind one address share an
allowance. Set a budget on the OpenAI project as the lasting spending limit.

## Before opening it to the public

- `sudo ss -ltnp` on the server shows no Docker listener (usually 2375 or 2376),
  and port 8000 only on `127.0.0.1`.
- `docker info` works as the Replay user and shows no warnings about missing
  CPU, memory, or process limits.
- One generation, rule check, generated-rule run, and SMA run work at the public
  URL.
