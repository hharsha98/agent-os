// Small pieces of the "Connected apps (MCP)" card: a copy button that says "Copied" once, and tabs that each show
// one line or one settings block to copy, with a sentence on where it goes.
import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { MCP_COPY_DONE } from "../connectedAppsShared";
import Tabs, { tabPanelProps } from "./Tabs";

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard access denied; the text is still on screen to select by hand.
    }
  }
  return (
    <>
      <button type="button" className="os-btn os-btn--secondary" aria-label={label} onClick={() => void copy()}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />} {copied ? MCP_COPY_DONE : "Copy"}
      </button>
      {/* The result is announced once, here, not by the button. */}
      <span className="os-visually-hidden" role="status">
        {copied ? MCP_COPY_DONE : ""}
      </span>
    </>
  );
}

export interface Snippet {
  id: string;
  label: string;
  where: string;
  text: string;
  note?: string;
}

export function SnippetTabs({ idPrefix, label, snippets }: { idPrefix: string; label: string; snippets: Snippet[] }) {
  const [value, setValue] = useState(snippets[0]?.id ?? "");
  const current = snippets.find((snippet) => snippet.id === value) ?? snippets[0];
  if (!current) return null;
  return (
    <div className="os-saf-snip">
      <Tabs
        label={label}
        idPrefix={idPrefix}
        tabs={snippets.map(({ id, label: name }) => ({ id, label: name }))}
        value={current.id}
        onChange={setValue}
      />
      <div {...tabPanelProps(idPrefix, current.id)} className="os-saf-snip__panel">
        <p className="os-saf-mcp__note">{current.where}</p>
        <pre className="os-saf-snip__code os-mono" tabIndex={0} aria-label={`${current.label}: text to copy`}>{current.text}</pre>
        {current.note ? <p className="os-saf-mcp__note">{current.note}</p> : null}
        <div>
          <CopyButton text={current.text} label={`Copy the ${current.label} text`} />
        </div>
      </div>
    </div>
  );
}
