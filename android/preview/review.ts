const params = new URLSearchParams(location.search);
const screenPicker = document.querySelector<HTMLSelectElement>("#screen")!;
const art = document.querySelector<HTMLSelectElement>("#art")!;
const device = document.querySelector<HTMLSelectElement>("#device")!;
const frame = document.querySelector("iframe")!;
const main = document.querySelector("main")!;
for (const el of [screenPicker,device,art]) {
  const value = params.get(el.id);
  if (value && [...el.options].some(o => o.value === value)) el.value = value;
}
// Native select popups can disappear in embedded desktop webviews.
// Keep the original options and change handlers as the source of truth.
function picker(select: HTMLSelectElement) {
  const box = document.createElement("div");
  box.className = "picker";
  const trigger = document.createElement("button");
  const menu = document.createElement("div");
  menu.className = "choices";
  menu.id = select.id + "-choices";
  menu.role = "menu";
  menu.hidden = true;
  const label = select.getAttribute("aria-label")!;
  menu.setAttribute("aria-label", label);
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-controls", menu.id);
  select.before(box);
  box.append(trigger, menu);
  box.hidden = select.hidden;
  select.hidden = true;
  function close() {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }
  const options = [...select.options].map((option, i) => {
    const button = document.createElement("button");
    button.textContent = option.text;
    button.role = "menuitemradio";
    button.tabIndex = -1;
    button.onclick = () => {
      select.selectedIndex = i;
      sync();
      trigger.focus();
      select.dispatchEvent(new Event("change", { bubbles: true }));
    };
    menu.append(button);
    return button;
  });
  function sync() {
    close();
    trigger.textContent = select.selectedOptions[0].text;
    trigger.setAttribute("aria-label", label + ", " + trigger.textContent);
    options.forEach((option,i) => option.setAttribute("aria-checked", String(select.selectedIndex === i)));
  }
  function open() {
    const r = trigger.getBoundingClientRect();
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    menu.style.top = r.bottom + 5 + "px";
    menu.style.maxHeight = innerHeight - r.bottom - 12 + "px";
    menu.style.minWidth = r.width + "px";
    menu.style.left = Math.max(4, Math.min(r.left, innerWidth - menu.offsetWidth - 6)) + "px";
    options[select.selectedIndex].focus();
  }
  trigger.onclick = () => menu.hidden ? open() : close();
  box.onkeydown = e => {
    if (e.key === "Escape") { close(); trigger.focus(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    if (menu.hidden) return open();
    const i = options.indexOf(document.activeElement as HTMLButtonElement);
    const n = options.length;
    options[e.key === "Home" ? 0 : e.key === "End" ? n-1 : (i + (e.key === "ArrowUp" ? -1 : 1) + n) % n].focus();
  };
  box.addEventListener("focusout", e => { if (!box.contains(e.relatedTarget as Node | null)) close(); });
  document.addEventListener("pointerdown", e => { if (!box.contains(e.target as Node)) close(); });
  window.addEventListener("blur", close);
  window.addEventListener("resize", close);
  sync();
  return box;
}
picker(screenPicker);
const artPicker = picker(art);
picker(device);

let rotated = params.get("rotate") === "1";
const sizes: Record<string,number[]> = {tablet:[1280,800],phone:[390,844],small:[360,720]};
function layout() {
  let [w,h] = sizes[device.value];
  if (rotated) [w,h] = [h,w];
  const scale = Math.min(1, (main.clientWidth-24)/w, (main.clientHeight-24)/h);
  Object.assign(frame.style,{width:w+"px",height:h+"px",transform:"scale("+scale+")",
    left:(main.clientWidth-w*scale)/2+"px",top:(main.clientHeight-h*scale)/2+"px"});
  document.querySelector("output")!.textContent = w+" × "+h+" · "+Math.round(scale*100)+"%";
  const values = new URLSearchParams({screen:screenPicker.value,device:device.value,rotate:rotated?"1":"0"});
  if (screenPicker.value === "wide") values.set("art", art.value);
  history.replaceState(null,"","/review?"+values);
}
function reset() {
  artPicker.hidden = screenPicker.value !== "wide";
  const url = "/?screen="+screenPicker.value+(artPicker.hidden ? "" : "&art="+art.value);
  frame.src = url;
  document.querySelector<HTMLAnchorElement>("#direct")!.href = url;
  layout();
}
device.onchange = () => {rotated = false; layout();};
screenPicker.onchange = art.onchange = reset;
document.querySelector<HTMLButtonElement>("#rotate")!.onclick = () => {rotated = !rotated; layout();};
document.querySelector<HTMLButtonElement>("#reset")!.onclick = reset;
new ResizeObserver(layout).observe(main);
reset();
