r"""
Live FREE/BUSY for the configured extensions.

    Asterisk --DeviceStateChange--> this thread --> snapshot() --> /api/asterisk/extensions
                                               \-> subscribers -> /api/asterisk/events (SSE)

WHY THIS IS NOT IN asterisk_ami.py

That module's contract is one connection per request, opened and closed, holding
no state — which is what makes it safe to call from any request thread without
locking. This is the opposite shape: a single socket held open for the life of
the process, spoken to by nobody, read forever. Putting a long-lived event
listener behind that module's docstring would make both harder to reason about,
so it lives here and borrows only the wire protocol.

WHAT IT REFUSES TO GUESS

State is only ever reported for a device Asterisk has actually told us about. If
the listener is not connected, every extension reads `unknown` rather than
keeping the last value it saw — a phone that was free ten minutes ago is not
evidence about now, and a dashboard confidently showing FREE for a PBX it has
lost contact with is worse than one admitting it does not know.

PERMISSIONS

Needs an AMI account with `read` covering the call and system classes:

    read = config,call,system

With the `config`-only account this application shipped with, Asterisk accepts
the login, accepts `Events: on`, and then sends nothing at all — no error, just
silence. `available` stays False and `message` says so, rather than the
dashboard quietly showing every extension as unknown forever with no reason.
"""

import queue
import threading
import time

from asterisk_ami import AsteriskError, _Connection, _settings

# Asterisk device states, mapped to the three things a dashboard can usefully
# say. Anything unlisted becomes "unknown" rather than being forced into one of
# these, so a state this was never taught is visible as a gap.
PRESENCE = {
    "NOT_INUSE": "free",
    "INUSE": "busy",
    "BUSY": "busy",
    "ONHOLD": "busy",
    # On a call *and* being offered another: precisely the call-waiting moment.
    # Kept distinct from plain "busy" rather than folded into it, because "this
    # extension is busy and something is ringing at it right now" is the one
    # state an operator watching the dashboard most needs to be able to see.
    "RINGINUSE": "busy_ringing",
    "RINGING": "ringing",
    "UNAVAILABLE": "unavailable",
    "INVALID": "unavailable",
    "UNKNOWN": "unknown",
}

# How long to wait before reconnecting, growing to a ceiling. A PBX that is down
# for an hour should not be probed every second for that hour.
RECONNECT_DELAY = 2.0
RECONNECT_DELAY_MAX = 30.0

# Dropped into every subscriber queue on a timer, so an idle SSE stream still
# writes something and a dead client is noticed rather than held open forever.
HEARTBEAT_SECONDS = 20.0


class _Listener:
    """The single background reader. One instance, created at import."""

    def __init__(self):
        self._lock = threading.Lock()
        self._states = {}
        self._available = False
        self._message = "The device state listener has not been started."
        self._subscribers = set()
        self._thread = None
        self._stop = threading.Event()

    # -- what the rest of the app sees ---------------------------------------

    def start(self):
        """Begin listening. Safe to call more than once; only the first starts a thread."""
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            # A daemon thread, so a socket blocked on recv() from an unreachable
            # PBX can never keep the process alive after the server stops.
            self._thread = threading.Thread(
                target=self._run, name="device-state", daemon=True
            )
            self._thread.start()

    def stop(self):
        self._stop.set()

    def snapshot(self):
        """Everything known right now, safe to serialise."""
        with self._lock:
            return {
                "available": self._available,
                "message": self._message,
                "states": dict(self._states),
            }

    def presence(self, extension):
        """One extension's presence, or 'unknown'."""
        with self._lock:
            if not self._available:
                return "unknown"
            return self._states.get(str(extension), "unknown")

    def subscribe(self):
        """
        A queue that receives every change from now on.

        Bounded, and dropped-on-full rather than blocking: a browser that has
        stopped reading must never be able to stall the AMI reader, which is
        shared by every other subscriber.
        """
        channel = queue.Queue(maxsize=64)
        with self._lock:
            self._subscribers.add(channel)
        return channel

    def unsubscribe(self, channel):
        with self._lock:
            self._subscribers.discard(channel)

    def subscriber_count(self):
        with self._lock:
            return len(self._subscribers)

    # -- the thread ----------------------------------------------------------

    def _publish(self, payload):
        with self._lock:
            channels = list(self._subscribers)
        for channel in channels:
            try:
                channel.put_nowait(payload)
            except queue.Full:
                pass  # This client is not keeping up. Its stream will close.

    def _publish_status(self):
        """
        Tell subscribers what is known, whole.

        A status event carries the full state map, not just the flag. Subscribers
        replace their picture from it, so a listener that has just reconnected
        cannot leave a browser holding an extension that no longer exists — and
        an empty map is how "we have lost contact" reaches the page as UNKNOWN
        rather than as nothing changing.
        """
        payload = self.snapshot()
        payload["type"] = "status"
        self._publish(payload)

    def _set_unavailable(self, message):
        with self._lock:
            self._available = False
            self._message = message
            # Forget everything. See the module docstring: stale state presented
            # as current is the one failure mode worth designing against.
            self._states = {}
        self._publish_status()

    def _run(self):
        delay = RECONNECT_DELAY
        while not self._stop.is_set():
            try:
                settings = _settings()
            except AsteriskError as error:
                self._set_unavailable(error.message)
                return  # Not configured at all; retrying cannot help.

            try:
                self._session(settings)
                delay = RECONNECT_DELAY  # A clean run resets the backoff.
            except AsteriskError as error:
                self._set_unavailable(f"{error.message} Retrying.")
            except OSError as error:
                self._set_unavailable(f"Lost the connection to Asterisk — {error}. Retrying.")

            if self._stop.wait(delay):
                return
            delay = min(delay * 2, RECONNECT_DELAY_MAX)

    def _session(self, settings):
        """One connection, held until it fails."""
        with _Connection(settings, events=True) as connection:
            # Prime, so an extension that has been quietly busy since before this
            # process started is known without waiting for it to change.
            primed = self._prime(connection)
            if not primed:
                raise AsteriskError(
                    "Asterisk accepted the connection but sent no device states. The AMI "
                    "account needs 'read = config,call,system' in manager.conf for live "
                    "FREE/BUSY; it currently cannot see call state."
                )

            with self._lock:
                self._available = True
                self._message = "DeviceStateChange (live)"
            self._publish_status()

            while not self._stop.is_set():
                self._consume(connection._read_packet())

    def _prime(self, connection):
        """
        Ask for every device's current state.

        Returns whether anything arrived. Events are already flowing by now, so
        the reply and unrelated traffic interleave; every packet goes through the
        same handler and the loop simply ends on the completion event.
        """
        try:
            connection.action("DeviceStateList", action_id="device-state-prime")
        except AsteriskError:
            return False

        seen = 0
        deadline = time.monotonic() + connection.settings["timeout"]
        while time.monotonic() < deadline:
            packet = connection._read_packet()
            if packet.get("Event") == "DeviceStateListComplete":
                break
            if self._consume(packet):
                seen += 1
        return seen > 0

    def _consume(self, packet):
        """
        Fold one packet into the state map. Returns whether it was a device state.

        Only PJSIP devices are kept. Asterisk reports Local/, Custom/ and others
        through the same event, and none of them is an extension anybody dials.
        """
        if packet.get("Event") != "DeviceStateChange":
            return False

        device = packet.get("Device", "")
        technology, separator, name = device.partition("/")
        if not separator or technology.upper() != "PJSIP":
            return False

        # PJSIP/9002 and PJSIP/9002@... both name endpoint 9002.
        extension = name.split("@", 1)[0].strip()
        if not extension:
            return False

        presence = PRESENCE.get(packet.get("State", "").upper(), "unknown")
        with self._lock:
            if self._states.get(extension) == presence:
                return True  # Nothing changed; no reason to wake every browser.
            self._states[extension] = presence

        self._publish({"type": "presence", "extension": extension, "presence": presence})
        return True


_listener = _Listener()

# The module's public surface. Functions rather than the object, so callers
# cannot reach into the lock or the socket.
start = _listener.start
stop = _listener.stop
snapshot = _listener.snapshot
presence = _listener.presence
subscribe = _listener.subscribe
unsubscribe = _listener.unsubscribe
subscriber_count = _listener.subscriber_count
