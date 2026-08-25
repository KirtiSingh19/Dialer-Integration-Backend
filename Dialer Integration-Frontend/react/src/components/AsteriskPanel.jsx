/**
 * The read-only view of the PBX. Ported from the Asterisk card in
 * pages/dashboard.html + renderAsterisk() in js/dashboard.js.
 *
 * Loaded separately from the rest of the dashboard, and deliberately not awaited
 * alongside it: these two calls cross the network to another machine and can take
 * seconds when it is down, while everything else reads MySQL and returns in
 * milliseconds. Holding the page on an unresponsive PBX would make a healthy site
 * look broken.
 *
 * Neither call throws — services/api.js turns every failure into a report — so a
 * switch that is off simply shows as Disconnected.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  fetchAsteriskStatus,
  fetchAsteriskExtensions,
  fetchDeviceState,
  openDeviceStateStream,
} from '../services/api.js';
import { usePhone } from '../hooks/usePhone.js';

/**
 * What the browser phone knows about the extension it is registered as.
 *
 * Returns `[extension, presence]`, or `[null]` when it has nothing to say.
 *
 * This is first-hand knowledge and it arrives with no lag at all — the same
 * state change that lights up the Phone page repaints this badge, with no event
 * to travel from Asterisk and no poll to wait for. It is also the only source
 * available until the AMI account is granted `read = config,call,system`.
 *
 * It can only ever speak for ONE extension: the one registered in this browser.
 * That is enough to be authoritative for it, because pjsip.conf gives each AOR
 * `max_contacts = 1` with `remove_existing = yes` — if this browser holds 9002's
 * registration then no other device has it, so "this browser is not on a call"
 * really does mean 9002 is free. Every other extension is left to AMI.
 */
function browserPhonePresence(phone) {
  if (phone.status !== 'registered' || !phone.extension) return [null];

  // `waiting` and `held` are checked too: mid-swap, or while a second call is
  // being offered, `call` can read 'ringing' for a moment even though a
  // conversation is very much in progress. Any of the three means occupied.
  const onCall =
    (phone.call && phone.call !== 'idle') || Boolean(phone.waiting) || Boolean(phone.held);

  return [String(phone.extension), onCall ? 'busy' : 'free'];
}

/**
 * How each presence reads on screen.
 *
 * 'unknown' is deliberately its own state rather than being folded into FREE.
 * The listener reports it whenever it has lost contact with the PBX, and an
 * extension shown as FREE on the strength of a stale reading is the one thing
 * this panel must never do — somebody would transfer a caller to it.
 */
const PRESENCE = {
  free: ['ok', 'FREE'],
  busy: ['danger', 'BUSY'],
  // On a call and being offered another. Worth its own label: this is the state
  // where somebody is deciding whether to take a waiting call, and "BUSY" alone
  // would hide the half an operator can actually act on.
  busy_ringing: ['warn', 'BUSY · INCOMING'],
  ringing: ['warn', 'RINGING'],
  unavailable: ['neutral', 'OFFLINE'],
  unknown: ['neutral', 'UNKNOWN'],
};

export default function AsteriskPanel() {
  const [status, setStatus] = useState(null);
  const [endpoints, setEndpoints] = useState(null);
  const [busy, setBusy] = useState(false);

  // The SIP service is a module singleton living outside the React tree — the
  // same thing that keeps a call alive across navigation lets this card read
  // live call state while the Phone page is not even mounted.
  const [localExtension, localPresence] = browserPhonePresence(usePhone());

  // Presence is kept apart from `endpoints` rather than merged into it: the two
  // arrive on different schedules — the extension list on a page load, presence
  // whenever a phone changes state — and merging would mean rewriting the whole
  // list on every event.
  const [presence, setPresence] = useState({});
  const [live, setLive] = useState({ available: false, message: '' });

  const load = useCallback(async () => {
    setBusy(true);
    const [nextStatus, nextEndpoints] = await Promise.all([
      fetchAsteriskStatus(),
      fetchAsteriskExtensions(),
    ]);
    setStatus(nextStatus);
    setEndpoints(nextEndpoints);
    setBusy(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Live presence. Seeded with a fetch so the panel is correct before the first
  // phone changes state, then kept current by the stream.
  useEffect(() => {
    let cancelled = false;

    fetchDeviceState().then((snapshot) => {
      if (cancelled) return;
      setPresence(snapshot.states ?? {});
      setLive({ available: Boolean(snapshot.available), message: snapshot.message ?? '' });
    });

    const close = openDeviceStateStream(
      (payload) => {
        if (payload.type === 'presence') {
          setPresence((current) => ({ ...current, [payload.extension]: payload.presence }));
          return;
        }
        // A snapshot or a status change. Both carry the whole picture, so the
        // map is replaced rather than merged — a listener that has reconnected
        // must not leave a stale extension behind from before the gap.
        setPresence(payload.states ?? {});
        setLive({ available: Boolean(payload.available), message: payload.message ?? '' });
      },
      (connected) => {
        if (!connected) {
          setLive({
            available: false,
            message: 'Live extension status is not connected. Showing the last known state.',
          });
        }
      },
    );

    return () => {
      cancelled = true;
      close();
    };
  }, []);

  const connected = status?.connected;
  const rows = endpoints?.extensions ?? [];

  return (
    <section className="card tw-mt-3" aria-labelledby="asteriskHeading">
      <div className="card-header">
        <div>
          <h2 id="asteriskHeading">Asterisk server</h2>
          <p className="card-header__hint">Read-only link to the PBX</p>
        </div>
        <button className="btn btn-outline-secondary btn-sm" type="button" onClick={load} disabled={busy}>
          <i className="bi bi-arrow-clockwise" aria-hidden="true" /> Refresh status
        </button>
      </div>
      <div className="card-body">
        <dl className="asterisk-facts">
          <div>
            <dt>Asterisk status</dt>
            <dd>
              {!status ? (
                <span className="skeleton" />
              ) : (
                <span className={`status status--${connected ? 'ok' : 'danger'}`}>
                  <span className="status__dot" aria-hidden="true" />
                  {connected ? 'Connected' : 'Disconnected'}
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt>Server</dt>
            <dd className="num">{status?.host || '—'}</dd>
          </div>
          <div>
            <dt>AMI port</dt>
            <dd className="num">{status?.port || '—'}</dd>
          </div>
          <div>
            <dt>Extensions</dt>
            <dd>{endpoints?.success ? String(rows.length) : '—'}</dd>
          </div>
        </dl>

        <p className="tw-mt-3 tw-mb-0 tw-text-xs tw-text-muted">
          {connected
            ? endpoints?.status_source
              ? `Extensions read from ${endpoints.status_source}.`
              : ''
            : status?.message ?? ''}
        </p>

        {rows.length > 0 && (
          <div className="tw-mt-3">
            <ul className="asterisk-extensions">
              {rows.map((row) => {
                // Browser phone first, then AMI, then nothing. The browser is
                // preferred for its own extension only — see
                // browserPhonePresence() for why that is safe — and is the sole
                // source until the AMI account can see call state at all.
                const known =
                  (row.extension === localExtension ? localPresence : null) ??
                  presence[row.extension] ??
                  row.presence;
                const [tone, label] = PRESENCE[known] ?? PRESENCE.unknown;
                return (
                  <li key={row.extension}>
                    <span className="num">{row.extension}</span>
                    <span className="asterisk-extensions__meta">
                      {/* The same badge the Asterisk status line uses, so a
                          new state on this card reads as part of the existing
                          design rather than as a bolted-on indicator. */}
                      <span className={`status status--${tone}`}>
                        <span className="status__dot" aria-hidden="true" />
                        {label}
                      </span>
                      {row.context ? ` · ${row.context}` : ''}
                    </span>
                  </li>
                );
              })}
            </ul>
            {!live.available && (
              <p className="tw-mt-2 tw-mb-0 tw-text-xs tw-text-muted">
                {localExtension
                  ? `${localExtension} is reported live by the browser phone. Every other ` +
                    'extension needs AMI: '
                  : ''}
                {live.message}
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
