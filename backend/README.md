# IVR Manager — Backend

The API and Asterisk integration for the IVR Management System. Python 3.13, no
web framework, one third-party dependency.

## Where this sits

The backend is a sibling of the frontend project, not a subdirectory of it:

```
IVR-WEBSITE-V2/
├── Dialer Integration-Frontend/
│   ├── legacy/         the original HTML/CSS/JS app
│   └── react/          the React + Vite app that replaced it
└── backend/            ← you are here
```

The two halves share nothing but HTTP. The frontend calls `/api/...`; the
backend never serves or imports frontend code.

## Requirements

- Python 3.13
- MySQL 8.0
- Asterisk 22 reachable over AMI (optional — the app runs without it, and the
  dashboard simply reports the PBX as disconnected)

## Setup

```bash
python -m venv venv
venv/Scripts/python.exe -m pip install -r requirements.txt   # Windows
# source venv/bin/activate && pip install -r requirements.txt  # Linux/macOS

cp .env.example .env        # then fill it in
```

`requirements.txt` contains exactly one line: `mysql-connector-python`. The HTTP
server, AMI client, password hashing, config parsing and WAV reading are all
Python standard library.

## Configuration

All settings come from `.env`, read by `config.py`. A real environment variable
always wins over the file.

| Key | Purpose |
| --- | --- |
| `MYSQL_HOST` `MYSQL_PORT` `MYSQL_DATABASE` `MYSQL_USER` `MYSQL_PASSWORD` | Database connection |
| `API_HOST` `API_PORT` | Where the API listens (default `127.0.0.1:5000`) |
| `CORS_ORIGIN` | Only needed if the frontend is not proxied to the same origin |
| `ASTERISK_HOST` `ASTERISK_AMI_PORT` | AMI endpoint |
| `ASTERISK_AMI_USERNAME` `ASTERISK_AMI_SECRET` | AMI credentials — never sent to the browser |
| `AUDIO_DIR` | Override for uploaded prompts (default `./uploads`) |
| `SEED_AUDIO_DIR` | Override for the demo prompts imported on first run |
| `MAX_AUDIO_BYTES` | Upload ceiling (default 20 MB) |
| `ASTERISK_BUSY_SOUND` | Played when a call is rejected or unanswered (default: three stock prompts) |
| `ASTERISK_BUSY_REPEATS` | How many times, before hanging up (default 2) |
| `ASTERISK_ENDPOINT_TIMEOUT` | Seconds to ring before a call counts as unanswered (default 20) |
| `ASTERISK_ENDPOINT_EXCLUDE` | Extensions to leave out of the generated endpoint context |

`SEED_AUDIO_DIR` matters after the v2 move: the demo prompts live in the
frontend project, so `config.py` reaches across to it. It tries the v2 layout,
then the React app's `public/`, then the pre-v2 location, and the environment
variable overrides all three.

## Running

```bash
venv/Scripts/python.exe -u server.py
```

Listens on `http://127.0.0.1:5000`. `database.init_schema()` runs on every boot
and creates any missing tables, so a fresh MySQL database needs no manual setup.

## Accounts

There is no default account. Create the first one:

```bash
venv/Scripts/python.exe manage_users.py add <username> --admin
```

Other commands: `list`, `delete <username>`, `passwd <username>`,
`role <username> admin|user`.

Only admins can reach Call History; the check is server-side in
`server.py:_require_admin()`, not by hiding the link.

## Layout

| File | Responsibility |
| --- | --- |
| `server.py` | HTTP only — routing, auth guard, status codes. Writes no SQL. |
| `auth.py` | Passwords (scrypt), sessions, roles |
| `models.py` | All IVR and audio SQL |
| `database.py` | Connection and schema creation |
| `validators.py` | Input rules; raises `ValidationError` with a field name |
| `dialplan.py` | Turns MySQL rows into Asterisk dialplan text. No I/O. |
| `asterisk_ami.py` | AMI socket client |
| `recordings.py` | Call recordings on disk and in MySQL |
| `audio_store.py` | Prompt files on disk |
| `config.py` | Reads `.env` |
| `manage_users.py` | Account CLI |

`testing.py` is a standalone AMI diagnostic and is not part of the running
server. `app.py` is empty and unused.

## Asterisk

Only `AMI` is used — never ARI. The backend writes exactly one file on the PBX,
`ivr_manager.conf`, containing contexts named `ivrmanager-*`. `extensions.conf`
and `pjsip.conf` are hand-owned and never overwritten; `[internal]` reaches the
generated dialplan through `include =>` lines added by hand — one for
`ivrmanager-ivrs`, one for `ivrmanager-endpoints`.

The AMI account needs `write = config`. For live FREE/BUSY it also needs to see
call state:

    read = config,call,system
    write = config

`command` is still not needed and deliberately not granted. With `read = config`
alone the login is accepted, no events ever arrive, and the dashboard honestly
reports every extension as `UNKNOWN` rather than guessing.

`ivr_manager.conf` must be writable by the user Asterisk runs as, or every sync
fails with `Save of config failed`:

    chown asterisk:asterisk /etc/asterisk/ivr_manager.conf
    chmod 660 /etc/asterisk/ivr_manager.conf

### Busy handling and call waiting

`[ivrmanager-endpoints]` dials each configured PJSIP endpoint and sends anything
that is not answered to `[ivrmanager-busy]`, which plays the "please try later"
prompt and hangs up. A rejected call, an ignored one and an unregistered phone
all take that path — `${DIALSTATUS}` is checked so a call that *was* answered and
has simply ended does not.

An extension written directly into `[internal]` still beats one reached through
an `include`, so adopting this is opt-in per extension: delete that extension's
hand-written `exten = ...,Dial(...)` line and the generated one takes over.

Call waiting itself is pure SIP and involves no AMI at all. Asterisk delivers the
second `INVITE` because no `device_state_busy_at` is set on the endpoints, and
the browser holds both calls — see `services/phone-service.js` in the frontend.

## Notes

- Uploaded prompts are stored in `uploads/` on this machine. Asterisk plays from
  its own sounds directory on the PBX, and there is no file transfer between the
  two — a prompt that is not already installed on Asterisk will not play.
- Call recordings are captured in the browser, not by Asterisk, because the AMI
  account is refused `MixMonitor`. Calls that never touch a browser are therefore
  never recorded.