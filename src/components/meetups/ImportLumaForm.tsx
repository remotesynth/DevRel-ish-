import { useState, type SubmitEvent } from "react";
import { MAX_CALENDAR_BYTES, MAX_LUMA_EVENTS, type LumaDraft } from "../../lib/luma-import-types";
import type { Mode } from "../../lib/gathering-input";

type PreviewRow = LumaDraft & { selected: boolean };
type Preview = { events: LumaDraft[]; truncated: boolean; unsupported: number };
type Publication = {
  results: { id: string; title: string; status: "published" | "existing" }[];
  pending: number;
  syncing: boolean;
};

async function importRequest<T>(body: BodyInit, contentType = "application/json"): Promise<T> {
  const response = await fetch("/api/import/luma", {
    method: "POST",
    headers: { "Content-Type": contentType },
    body,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new Error(data?.error ?? "The import could not be completed. Try again.");
  }
  return data as T;
}

function eventTime(event: LumaDraft): string {
  if (event.startsAt.length === 10) {
    const format = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
    const start = new Date(event.startsAt);
    const last = new Date(event.endsAt ?? event.startsAt);
    if (event.endsAt) last.setUTCDate(last.getUTCDate() - 1);
    return `${format.formatRange(start, last)} · All day`;
  }

  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium", timeStyle: "short", timeZone: event.timeZone,
  }).format(new Date(event.startsAt)) + ` (${event.timeZone})`;
}

export default function ImportLumaForm({ timeZone, connectedUrl }: { timeZone: string; connectedUrl?: string }) {
  const [method, setMethod] = useState<"calendar" | "event">("calendar");
  const [rows, setRows] = useState<PreviewRow[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [unsupported, setUnsupported] = useState(0);
  const [publication, setPublication] = useState<Publication | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [previewUrl, setPreviewUrl] = useState("");
  const [sync, setSync] = useState(false);
  const selectableCount = rows?.filter((row) => row.selected).length ?? 0;

  function reset(nextMethod = method) {
    setMethod(nextMethod);
    setRows(null);
    setPublication(null);
    setError("");
    setPreviewUrl("");
    setSync(false);
  }

  async function loadCalendar(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const url = String(fields.get("calendarUrl") ?? "").trim();
    const file = fields.get("calendarFile");
    const hasFile = file instanceof File && file.size > 0;
    if (!url && !hasFile) {
      setError("Paste a subscription link or choose an .ics file.");
      return;
    }
    if (hasFile && file.size > MAX_CALENDAR_BYTES) {
      setError("Choose an .ics file under 1 MB.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const preview = hasFile
        ? await importRequest<Preview>(file, "text/calendar")
        : await importRequest<Preview>(JSON.stringify({ action: "preview", url }));
      setRows(preview.events.map((draft) => ({ ...draft, selected: !draft.existingId })));
      setPreviewUrl(hasFile ? "" : url);
      setUnsupported(preview.unsupported);
      setTruncated(preview.truncated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the calendar.");
    } finally {
      setBusy(false);
    }
  }

  function updateRow(index: number, change: Partial<PreviewRow>) {
    setRows((previous) => previous?.map((row, i) => i === index ? { ...row, ...change } : row) ?? null);
  }

  function toggleSync(enabled: boolean) {
    setSync(enabled);
    if (!enabled) {
      setRows((previous) => previous?.map((row) => row.existingId ? { ...row, selected: false } : row) ?? null);
    }
  }

  async function publish(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    function value(name: string): string { return String(fields.get(name) ?? "").trim(); }
    const events: LumaDraft[] = rows
      ? rows.filter((row) => row.selected)
      : [{
        uid: null, url: value("eventUrl"), title: value("title"), description: value("description"),
        startsAt: value("startsAt"), endsAt: value("endsAt") || null, timeZone,
        mode: value("mode") as Mode, venue: value("venue"),
      }];

    setBusy(true);
    setError("");
    try {
      setPublication(await importRequest<Publication>(JSON.stringify({
        action: "publish", events, confirmedPublic: fields.has("publicEvent"),
        syncUrl: sync ? previewUrl : undefined,
      })));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not publish these events.");
    } finally {
      setBusy(false);
    }
  }

  const confirmation = (
    <label className="luma-check luma-confirm">
      <input name="publicEvent" type="checkbox" required />
      <span>I organize these events and confirm that the listing details are public.</span>
    </label>
  );

  if (publication) {
    const published = publication.results.filter((row) => row.status === "published").length;
    return (
      <section className="luma-form" aria-label="Luma import results">
        <div className="alert alert-success" role="status">
          {published > 0 ? `Published ${published} ${published === 1 ? "listing" : "listings"}.` : "These events are already listed."}
          {publication.syncing && " Calendar sync is enabled for the selected events."}
          {publication.pending > 0 && " ATProto publication is queued."}
        </div>
        <ul className="luma-results">
          {publication.results.map((row, index) => (
            <li key={`${row.id}-${index}`}>
              <a href={`/gatherings/${row.id}/rsvp`}>{row.title}</a>
              {row.status === "existing" && <span>{publication.syncing ? "Added to sync" : "Already listed"}</span>}
            </li>
          ))}
        </ul>
        <div className="luma-actions">
          {publication.syncing && <a className="btn btn-primary" href="/dashboard/gatherings/import-luma?sync=connected#luma-sync">Manage calendar sync</a>}
          <button type="button" className="btn btn-secondary" onClick={() => reset()}>Import more</button>
          <a className="btn btn-ghost" href="/dashboard/gatherings">Back to gatherings</a>
        </div>
      </section>
    );
  }

  if (rows) {
    return (
      <form method="post" className="luma-form" onSubmit={publish}>
        <h2>Review upcoming events</h2>
        {rows.length === 0 && <p role="status">This calendar has no upcoming events ready to import.</p>}
        {truncated && <p className="form-hint">Showing {MAX_LUMA_EVENTS} events ready to import. Load the calendar again to review the next batch.</p>}
        {unsupported > 0 && <p className="form-hint">Skipped {unsupported} {unsupported === 1 ? "entry" : "entries"} with an unsupported date, recurrence, or missing Luma information.</p>}
        {previewUrl && rows.some((row) => !row.synced) && (
          <label className="luma-check">
            <input type="checkbox" checked={sync} disabled={busy} onChange={(e) => toggleSync(e.target.checked)} />
            <span>Keep selected events synced from Luma<small>Updates the schedule and applies explicit cancellations from this calendar.</small></span>
          </label>
        )}
        {rows.length > 0 && (
          <ul className="luma-preview">
            {rows.map((row, index) => (
              <li key={row.url}>
                <label className="luma-check">
                  <input type="checkbox" checked={row.selected} disabled={busy || !!row.synced || (!!row.existingId && !sync)} onChange={(e) => updateRow(index, { selected: e.target.checked })} />
                  <span><strong>{row.title}</strong><small>{eventTime(row)}</small></span>
                </label>
                {row.existingId ? (
                  <a className="luma-preview-detail" href={`/gatherings/${row.existingId}/rsvp`}>{row.synced ? "Sync enabled" : "Already listed"}</a>
                ) : (
                  <details className="luma-preview-detail">
                    <summary>Listing details</summary>
                    <label className="form-group">
                      <span>Title</span>
                      <input type="text" maxLength={100} value={row.title} onChange={(e) => updateRow(index, { title: e.target.value })} />
                    </label>
                    <label className="form-group">
                      <span>Public description (optional)</span>
                      <textarea rows={3} maxLength={1900} value={row.description ?? ""} onChange={(e) => updateRow(index, { description: e.target.value })} />
                    </label>
                    <a href={row.url} target="_blank" rel="noopener noreferrer">View original on Luma</a>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}
        {selectableCount > 0 && confirmation}
        {error && <div role="alert" className="alert alert-error">{error}</div>}
        <div className="luma-actions">
          {selectableCount > 0 && <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? "Saving…" : sync ? "Publish and sync selected events" : `Publish ${selectableCount} ${selectableCount === 1 ? "event" : "events"}`}
          </button>}
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => reset()}>Choose another calendar</button>
        </div>
      </form>
    );
  }

  return (
    <div className="luma-form">
      <div className="luma-methods" aria-label="Import method" role="group">
        <button type="button" className="btn btn-sm" aria-pressed={method === "calendar"} disabled={busy} onClick={() => reset("calendar")}>Public calendar</button>
        <button type="button" className="btn btn-sm" aria-pressed={method === "event"} disabled={busy} onClick={() => reset("event")}>Single event</button>
      </div>
      {method === "calendar" ? (
        <form method="post" className="luma-form luma-fields" onSubmit={loadCalendar}>
          <div className="form-group">
            <label htmlFor="luma-calendar">Luma iCal subscription link</label>
            <input id="luma-calendar" name="calendarUrl" type="url" defaultValue={connectedUrl} placeholder="https://api.lu.ma/ics/get?…" aria-describedby="luma-calendar-help" />
            <p id="luma-calendar-help" className="form-hint">On your public Luma calendar, use <strong>Add iCal Subscription</strong> to copy the link.</p>
          </div>
          <div className="form-group">
            <label htmlFor="luma-file">Or upload a public Luma calendar file</label>
            <input id="luma-file" name="calendarFile" type="file" accept=".ics,text/calendar" />
          </div>
          {error && <div role="alert" className="alert alert-error">{error}</div>}
          <div className="luma-actions"><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Reading calendar…" : "Preview events"}</button></div>
        </form>
      ) : (
        <form method="post" className="luma-form luma-fields" onSubmit={publish}>
          <div className="form-group">
            <label htmlFor="luma-event">Public Luma event link</label>
            <input id="luma-event" name="eventUrl" type="url" placeholder="https://luma.com/your-event" required />
          </div>
          <div className="form-group">
            <label htmlFor="luma-title">Title</label>
            <input id="luma-title" name="title" type="text" required maxLength={100} />
          </div>
          <div className="luma-dates">
            <label className="form-group"><span>Starts ({timeZone})</span><input name="startsAt" type="datetime-local" required /></label>
            <label className="form-group"><span>Ends (optional)</span><input name="endsAt" type="datetime-local" /></label>
          </div>
          <div className="luma-dates">
            <label className="form-group"><span>Format</span>
              <select name="mode"><option value="inperson">In person</option><option value="virtual">Online</option><option value="hybrid">Hybrid</option></select>
            </label>
            <label className="form-group"><span>Public venue (optional)</span><input name="venue" type="text" maxLength={160} /></label>
          </div>
          <label className="form-group"><span>Public description (optional)</span><textarea name="description" rows={3} maxLength={1900} /></label>
          {confirmation}
          {error && <div role="alert" className="alert alert-error">{error}</div>}
          <div className="luma-actions"><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Publishing…" : "Publish event"}</button></div>
        </form>
      )}
    </div>
  );
}
