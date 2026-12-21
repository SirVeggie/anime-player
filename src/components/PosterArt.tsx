import "./PosterArt.css";

/** Artwork in a portrait slot, shared by desktop and Android. */
export function PosterArt({ src, fallback }: { src: string; fallback?: string }) {
  return (
    <span key={src} className="poster-art">
      <img loading="lazy" decoding="async" alt="" src={src}
        onError={e => {
          const img = e.currentTarget;
          if (fallback && img.getAttribute("src") !== fallback) img.src = fallback;
        }}
        onLoad={e => {
          const img = e.currentTarget;
          if (img.naturalWidth >= img.naturalHeight) {
            img.parentElement?.style.setProperty("--frame", `url("${img.currentSrc}")`);
            img.classList.add("wide");
            if (img.naturalWidth * 3 > img.naturalHeight * 4) img.classList.add("crop");
          }
          img.classList.add("ready");
        }}
      />
    </span>
  );
}
