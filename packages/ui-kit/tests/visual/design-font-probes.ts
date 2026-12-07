export const previewFaces = [
  { family: "DM Serif Text", weight: 400, style: "normal" },
  { family: "DM Serif Text", weight: 400, style: "italic" },
  ...[400, 500, 600, 700].map((weight) => ({ family: "JetBrains Mono", weight, style: "normal" })),
  ...[400, 500, 600, 700].map((weight) => ({
    family: "Plus Jakarta Sans",
    weight,
    style: "normal",
  })),
];

export function appendDesignFontProbes(faces: typeof previewFaces): HTMLDivElement {
  const host = document.createElement("div");
  host.dataset.designFontChecks = "";
  host.style.cssText =
    "position:fixed;left:0;top:0;pointer-events:none;background:white;color:black";
  for (const { family, weight, style } of faces) {
    const probe = document.createElement("span");
    probe.dataset.fontFamily = family;
    probe.style.font = `${style} ${weight} 16px '${family}'`;
    probe.textContent = "Odysseus 09:12 accepted";
    host.append(probe);
  }
  document.body.append(host);
  // CSS.getPlatformFontsForNode reads existing layout and does not force it.
  host.getBoundingClientRect();
  return host;
}
