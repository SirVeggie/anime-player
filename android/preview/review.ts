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
  art.hidden = screenPicker.value !== "wide";
  const url = "/?screen="+screenPicker.value+(art.hidden ? "" : "&art="+art.value);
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
