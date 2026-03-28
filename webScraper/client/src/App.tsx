import { useEffect, useState } from "react";
import "./App.css";

type HealthResponse = {
  ok: boolean;
  message: string;
};

type ExtractContactsResponse =
  | {
      ok: true;
      data: unknown;
      duplicates?: { email: string; contact_name: string }[];
      addedCount?: number;
      duplicateCount?: number;
    }
  | { ok: false; error: string; raw?: string };

function ContactExtractorPanel({ label }: { label: string }) {
  const [url, setUrl] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [contactsResult, setContactsResult] =
    useState<ExtractContactsResponse | null>(null);

  const handleExtractContacts = async () => {
    try {
      setExtracting(true);
      setContactsResult(null);

      const res = await fetch("/api/extract-contacts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });

      const json = (await res.json()) as ExtractContactsResponse;
      setContactsResult(json);
    } catch (e) {
      setContactsResult({
        ok: false,
        error: e instanceof Error ? e.message : "Unknown error",
      });
    } finally {
      setExtracting(false);
    }
  };

  return (
    <div
      style={{
        minWidth: 0,
        padding: 16,
        border: "1px solid #333",
        borderRadius: 12,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <h2 style={{ marginTop: 0 }}>Extract contacts — {label}</h2>

      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://example.com"
          style={{
            flex: 1,
            minWidth: 0,
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid #444",
            background: "transparent",
            color: "inherit",
          }}
        />

        <button
          type="button"
          onClick={handleExtractContacts}
          disabled={extracting || url.trim().length === 0}
          style={{
            padding: "10px 14px",
            borderRadius: 10,
            border: "1px solid #444",
            cursor: extracting ? "not-allowed" : "pointer",
            flexShrink: 0,
          }}
        >
          {extracting ? "Extracting..." : "Extract Contacts"}
        </button>
      </div>

      {contactsResult && (
        <div style={{ marginTop: 12 }}>
          <p style={{ margin: "8px 0" }}>
            {contactsResult.ok ? "✅ Extracted contacts" : "❌ Extraction failed"}
          </p>

          {contactsResult.ok &&
            contactsResult.duplicateCount !== undefined &&
            contactsResult.duplicateCount > 0 && (
              <p style={{ margin: "8px 0", color: "#f59e0b" }}>
                ⚠️ {contactsResult.duplicateCount} duplicate(s) skipped (not added):
              </p>
            )}
          {contactsResult.ok && (contactsResult.duplicates?.length ?? 0) > 0 && (
            <ul style={{ margin: "4px 0", paddingLeft: 20, color: "#f59e0b" }}>
              {contactsResult.duplicates?.map((d, i) => (
                <li key={i}>
                  {d.contact_name || "Unknown"} — {d.email}
                </li>
              ))}
            </ul>
          )}
          {contactsResult.ok && contactsResult.addedCount !== undefined && (
            <p style={{ margin: "8px 0" }}>
              Added: {contactsResult.addedCount} contact(s)
            </p>
          )}

          <pre
            style={{
              marginTop: 8,
              padding: 12,
              background: "#111",
              borderRadius: 8,
              overflow: "auto",
              whiteSpace: "pre-wrap",
              lineHeight: 1.4,
              textAlign: "left",
            }}
          >
            {JSON.stringify(contactsResult, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [loading, setLoading] = useState(true);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);

  useEffect(() => {
    const run = async () => {
      try {
        setLoading(true);
        setHealthError(null);

        const res = await fetch("/api/health");
        if (!res.ok) throw new Error(`Request failed: ${res.status}`);

        const json = (await res.json()) as HealthResponse;
        setHealth(json);
      } catch (e) {
        setHealthError(e instanceof Error ? e.message : "Unknown error");
      } finally {
        setLoading(false);
      }
    };

    run();
  }, []);

  return (
    <div
      style={{
        width: "100%",
        maxWidth: 1400,
        margin: "40px auto",
        padding: 16,
        boxSizing: "border-box",
      }}
    >
      <h1>WebScraper</h1>

      <div
        style={{
          marginTop: 16,
          padding: 16,
          border: "1px solid #333",
          borderRadius: 12,
        }}
      >
        <h2 style={{ marginTop: 0 }}>Backend Status</h2>

        {loading && <p>Checking backend...</p>}

        {!loading && healthError && (
          <p>
            ❌ Not connected — <code>{healthError}</code>
          </p>
        )}

        {!loading && health && (
          <p>
            ✅ Connected — <b>{health.message}</b>
          </p>
        )}
      </div>

      <div
        style={{
          marginTop: 16,
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
          gap: 16,
          alignItems: "stretch",
        }}
      >
        <ContactExtractorPanel label="Agent" />
        <ContactExtractorPanel label="Other" />
      </div>
    </div>
  );
}
