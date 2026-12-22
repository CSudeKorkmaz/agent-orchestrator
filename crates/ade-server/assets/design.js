// ADE design mode: injected into previewed pages by the ADE server.
// Click "Design mode", hover an element, click it: its selector, HTML and key
// styles are sent to the workspace's message box in ADE.
(() => {
  if (window.__adeDesign) return;
  window.__adeDesign = true;
  const STYLE_KEYS = [
    "display", "position", "box-sizing", "width", "height", "margin", "padding", "gap", "flex-direction",
    "justify-content", "align-items", "grid-template-columns", "color", "background-color", "background-image",
    "font-family", "font-size", "font-weight", "line-height", "letter-spacing", "text-align", "border",
    "border-radius", "box-shadow", "opacity", "z-index", "overflow", "cursor",
  ];
  const DEFAULTS = new Set(["none", "normal", "auto", "0px", "static", "visible", "rgba(0, 0, 0, 0)", "1", "start"]);

  const root = document.createElement("div");
  root.setAttribute("data-ade", "");
  const shadow = root.attachShadow({ mode: "closed" });
  shadow.innerHTML = `
    <style>
      .bar { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; display: flex; gap: 8px; align-items: center;
             font: 500 13px/1 system-ui, sans-serif; }
      button { all: unset; cursor: pointer; padding: 9px 13px; border-radius: 999px; background: #17181c; color: #e8e8ea;
               border: 1px solid #2c2e36; box-shadow: 0 6px 24px #0007; }
      button.on { background: #7c8cff; color: #fff; border-color: #7c8cff; }
      .toast { padding: 8px 12px; border-radius: 8px; background: #17181c; color: #3ecf8e; border: 1px solid #2c2e36; display: none; }
      .box { position: fixed; pointer-events: none; z-index: 2147483646; border: 2px solid #7c8cff; background: #7c8cff22;
             border-radius: 3px; display: none; }
      .tag { position: fixed; pointer-events: none; z-index: 2147483647; background: #7c8cff; color: #fff; font: 11px/1.4 monospace;
             padding: 1px 5px; border-radius: 3px; display: none; white-space: nowrap; }
    </style>
    <div class="box"></div><div class="tag"></div>
    <div class="bar"><span class="toast"></span><button title="Click an element and send it to the agent">◆ Design mode</button></div>`;
  const box = shadow.querySelector(".box");
  const tag = shadow.querySelector(".tag");
  const btn = shadow.querySelector("button");
  const toast = shadow.querySelector(".toast");
  let on = false;
  let cur = null;

  const mount = () => document.body ? document.body.appendChild(root) : requestAnimationFrame(mount);
  mount();

  const selector = (el) => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 6; e = e.parentElement) {
      if (e.id) { parts.unshift(`#${CSS.escape(e.id)}`); break; }
      let p = e.tagName.toLowerCase();
      const cls = [...e.classList].filter((c) => !/^(hover|focus|active)/.test(c)).slice(0, 2);
      if (cls.length) p += "." + cls.map((c) => CSS.escape(c)).join(".");
      const sib = e.parentElement ? [...e.parentElement.children].filter((x) => x.tagName === e.tagName) : [];
      if (sib.length > 1) p += `:nth-of-type(${sib.indexOf(e) + 1})`;
      parts.unshift(p);
      if (e === document.body) break;
    }
    return parts.join(" > ");
  };

  const show = (el) => {
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { display: "block", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    tag.textContent = `${el.tagName.toLowerCase()}${el.classList[0] ? "." + el.classList[0] : ""}  ${Math.round(r.width)}×${Math.round(r.height)}`;
    Object.assign(tag.style, { display: "block", left: `${r.left}px`, top: `${Math.max(0, r.top - 18)}px` });
  };
  const hide = () => { box.style.display = "none"; tag.style.display = "none"; };

  const set = (v) => {
    on = v;
    btn.classList.toggle("on", on);
    btn.textContent = on ? "Pick an element… (Esc)" : "◆ Design mode";
    document.documentElement.style.cursor = on ? "crosshair" : "";
    if (!on) hide();
  };
  btn.addEventListener("click", (e) => { e.stopPropagation(); set(!on); });

  const ours = (e) => e.composedPath().includes(root);
  document.addEventListener("mousemove", (e) => {
    if (!on || ours(e)) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el && el !== cur) { cur = el; show(el); }
  }, true);
  document.addEventListener("keydown", (e) => { if (on && e.key === "Escape") set(false); }, true);

  const flash = (msg, ok = true) => {
    toast.textContent = msg;
    toast.style.color = ok ? "#3ecf8e" : "#f2555a";
    toast.style.display = "inline-block";
    setTimeout(() => (toast.style.display = "none"), 2500);
  };

  const swallow = (e) => { if (on && !ours(e)) { e.preventDefault(); e.stopPropagation(); } };
  ["mousedown", "mouseup", "pointerdown", "pointerup"].forEach((t) => document.addEventListener(t, swallow, true));
  document.addEventListener("click", async (e) => {
    if (!on || ours(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const el = cur || e.target;
    const cs = getComputedStyle(el);
    const styles = {};
    for (const k of STYLE_KEYS) {
      const v = cs.getPropertyValue(k);
      if (v && !DEFAULTS.has(v)) styles[k] = v;
    }
    const r = el.getBoundingClientRect();
    const pick = {
      page_url: location.pathname + location.search + location.hash,
      selector: selector(el),
      html: el.outerHTML,
      styles,
      rect: [r.left, r.top, r.width, r.height],
      text: (el.innerText || "").trim(),
    };
    set(false);
    try {
      const res = await fetch("/__ade/pick", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pick), credentials: "same-origin" });
      flash(res.ok ? "✓ Added to the message box in ADE" : `Could not send (${res.status})`, res.ok);
    } catch {
      flash("Could not reach the ADE server", false);
    }
  }, true);
})();
