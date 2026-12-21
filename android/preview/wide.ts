// Optional review treatments. The default preview uses untouched Android CSS.
import "./wide.css";

document.addEventListener("load", e => {
  const img = e.target;
  if (img instanceof HTMLImageElement && img.parentElement?.classList.contains("poster")
    && img.naturalWidth > img.naturalHeight) {
    img.parentElement.style.setProperty("--frame", 'url("' + img.src + '")');
  }
}, true);
