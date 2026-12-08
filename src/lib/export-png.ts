/**
 * A part of the page → PNG, with no library: the element is cloned with the page's own CSS
 * and the Google fonts embedded into an SVG <foreignObject>, drawn on a canvas and saved.
 * Elements marked data-export="hide" (the "+" buttons) are drawn as a piece of the flow line.
 */

const fontCache = new Map<string, Promise<string>>();

const toDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error("leitura falhou"));
    r.readAsDataURL(blob);
  });

/** The page's Google fonts as @font-face rules with the files inside (latin subsets only). */
function embeddedFonts(): Promise<string> {
  const link = document.querySelector<HTMLLinkElement>('link[href*="fonts.googleapis.com/css"]');
  if (!link) return Promise.resolve("");
  const cached = fontCache.get(link.href);
  if (cached) return cached;
  const job = (async () => {
    try {
      const css = await (await fetch(link.href)).text();
      // Google's CSS: "/* latin */ @font-face { … }" blocks
      const blocks = css
        .split(/(?=\/\*\s*[\w-]+\s*\*\/)/)
        .filter((b) => /\/\*\s*latin(-ext)?\s*\*\//.test(b));
      const out: string[] = [];
      for (const b of blocks) {
        let face = b;
        for (const m of b.matchAll(/url\((https:[^)]+)\)/g)) {
          const url = m[1]!;
          const data = await toDataUrl(await (await fetch(url)).blob());
          face = face.replace(url, data);
        }
        out.push(face);
      }
      return out.join("\n");
    } catch {
      return ""; // without the font the image still comes out (system font)
    }
  })();
  fontCache.set(link.href, job);
  return job;
}

/** Every same-origin CSS rule of the page (Tailwind, theme variables, flow connectors). */
function pageCss() {
  const out: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) out.push(rule.cssText);
    } catch {
      /* cross-origin sheet (Google fonts): embedded separately */
    }
  }
  return out.join("\n");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface PngOptions {
  /** title written above the picture */
  title?: string;
  subtitle?: string;
  /** pixels per CSS pixel (2 = sharp on any screen) */
  scale?: number;
  background?: string;
  padding?: number;
}

/** Renders `el` (as it looks now, without the zoom of its parents) to a PNG blob. */
export async function elementToPng(el: HTMLElement, o: PngOptions = {}): Promise<Blob> {
  const pad = o.padding ?? 40;
  const scale = o.scale ?? 2;
  const bg = o.background ?? "#ffffff";

  // the picture: an optional title and a copy of the element
  const page = document.createElement("div");
  page.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  page.style.cssText = `display:inline-block;padding:${pad}px;background:${bg};box-sizing:border-box;font-family:var(--font-sans),system-ui,sans-serif;color:var(--color-foreground)`;
  if (o.title) {
    const h = document.createElement("div");
    h.style.cssText = "margin-bottom:24px;text-align:left";
    h.innerHTML = `<div style="font-size:22px;font-weight:600;line-height:1.3">${esc(o.title)}</div>${
      o.subtitle
        ? `<div style="font-size:13px;opacity:.65;margin-top:4px">${esc(o.subtitle)}</div>`
        : ""
    }`;
    page.appendChild(h);
  }
  const copy = el.cloneNode(true) as HTMLElement;
  copy.style.zoom = "1";
  // "+" buttons become a piece of the line they sit on (no gap in the picture)
  const stem = el.querySelector<HTMLElement>(".flow-stem");
  const line = stem ? getComputedStyle(stem).backgroundColor : "transparent";
  copy.querySelectorAll<HTMLElement>('[data-export="hide"]').forEach((x) => {
    x.innerHTML = "";
    x.style.cssText = `width:2px;min-width:2px;height:${x.offsetHeight || 24}px;border:0;border-radius:0;box-shadow:none;padding:0;background:${line}`;
  });
  page.appendChild(copy);

  // measured off-screen, at 100%, with the page's CSS
  const holder = document.createElement("div");
  holder.style.cssText = "position:fixed;left:-100000px;top:0;zoom:1;pointer-events:none";
  holder.appendChild(page);
  document.body.appendChild(holder);
  const width = Math.ceil(page.scrollWidth);
  const height = Math.ceil(page.scrollHeight);
  holder.remove();

  const css = `${await embeddedFonts()}\n${pageCss()}`;
  const html = new XMLSerializer().serializeToString(page);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<foreignObject x="0" y="0" width="100%" height="100%">` +
    `<style xmlns="http://www.w3.org/1999/xhtml">${esc(css)}</style>${html}` +
    `</foreignObject></svg>`;

  const img = new Image();
  img.decoding = "sync";
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("Não foi possível desenhar a imagem do fluxo"));
  });
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await loaded;

  // browsers refuse canvases above ~16k px a side: big flows get a smaller scale
  const s = Math.max(0.5, Math.min(scale, 16000 / width, 16000 / height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * s);
  canvas.height = Math.ceil(height * s);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Seu navegador não deixou criar a imagem");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(s, s);
  ctx.drawImage(img, 0, 0, width, height);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("Não foi possível gerar o PNG"))),
      "image/png",
    ),
  );
}

/** Saves a blob as a file download. */
export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** "Carrinho abandonado — WhatsApp" → "carrinho-abandonado-whatsapp" */
export const fileSlug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) || "fluxo";
