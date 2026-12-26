/**
 * Plain HTML pages served on the API host (spec/milestone-2/accounts.md).
 * They work without JavaScript and can never be framed.
 */

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ESCAPES[ch]!);
}

/** Tagged template that escapes every interpolated value unless it is `raw`. */
export function html(
  strings: TemplateStringsArray,
  ...values: Array<string | number | Raw | Raw[] | null | undefined | false>
): Raw {
  let out = strings[0]!;
  values.forEach((value, i) => {
    if (Array.isArray(value)) out += value.map((v) => v.value).join("");
    else if (value instanceof Raw) out += value.value;
    else if (value !== null && value !== undefined && value !== false)
      out += escapeHtml(String(value));
    out += strings[i + 1]!;
  });
  return new Raw(out);
}

export class Raw {
  constructor(readonly value: string) {}
}

/** Headers every platform page carries. */
export const PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https:; base-uri 'none'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const STYLE = `
body{font-family:system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;line-height:1.5}
h1{font-size:1.4rem}form{display:grid;gap:.6rem;margin:1rem 0}
label{display:grid;gap:.2rem;font-size:.95rem}
input{font:inherit;padding:.5rem;border:1px solid #bbb;border-radius:6px}
button{font:inherit;padding:.55rem;border-radius:6px;border:1px solid #333;background:#1a1a1a;color:#fff;cursor:pointer}
button.secondary{background:#fff;color:#1a1a1a}
.error{color:#a40000}.note{color:#555;font-size:.95rem}
`;

/** A full page with a title and body. */
export function page(title: string, body: Raw): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · dropsite</title>
        <style>
          ${new Raw(STYLE)}
        </style>
      </head>
      <body>
        <main>${body}</main>
      </body>
    </html>`.value;
}

/**
 * The platform 404, byte for byte the page the Docker edge answers
 * (deploy/docker/Caddyfile, `platform_404`), so that a name the server
 * answers for cannot be told from one the edge answers for.
 */
export const PLATFORM_404_HTML =
  '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Not found</title></head>\n<body><h1>Not found</h1><p>There is no site or page at this address.</p></body>\n</html>';

/** The platform 404 as a response, with the edge's headers. */
export function platform404Response(): Response {
  return new Response(PLATFORM_404_HTML, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
