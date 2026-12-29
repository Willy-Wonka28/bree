import { Fragment, type ReactNode } from "react";

/**
 * Renders Bree's chat text: short paragraphs, "- " lines as a stacked list,
 * and **bold** for the numbers. Plain React nodes only, never raw HTML.
 */
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
      <strong key={i}>{part.slice(2, -2)}</strong>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}

/** Models sometimes run a list into one line with bullets; put each item on its own line. */
export function normaliseLists(text: string): string {
  return text.replace(/\s+[•·]\s+/g, "\n- ").replace(/^[•·]\s+/gm, "- ");
}

type Block = { kind: "p"; text: string } | { kind: "ul"; items: string[] };

export function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  for (const raw of normaliseLists(text).split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const item = /^[-*]\s+(.*)$/.exec(line);
    const last = blocks[blocks.length - 1];
    if (item) {
      if (last?.kind === "ul") last.items.push(item[1]);
      else blocks.push({ kind: "ul", items: [item[1]] });
    } else {
      blocks.push({ kind: "p", text: line });
    }
  }
  return blocks;
}

export function RichText({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`rich${className ? ` ${className}` : ""}`}>
      {blocksOf(text).map((block, i) =>
        block.kind === "p" ? (
          <p key={i}>{inline(block.text)}</p>
        ) : (
          <ul key={i}>
            {block.items.map((item, j) => (
              <li key={j}>{inline(item)}</li>
            ))}
          </ul>
        ),
      )}
    </div>
  );
}
