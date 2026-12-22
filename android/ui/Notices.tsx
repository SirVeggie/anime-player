import { IconBack } from "./Icons";

const libraries = ["libmpv.so", "libavcodec.so", "libavdevice.so", "libavfilter.so", "libavformat.so", "libavutil.so",
  "libswresample.so", "libswscale.so", "libc++_shared.so"];

const Source = ({ path }: { path: string }) => <a href={`https://github.com/${path}`} target="_blank" rel="noreferrer">github.com/{path}</a>;

/** Facts come from the pinned upstream release and from what the libraries say about themselves. */
export function Notices({ back }: { back: () => void }) {
  return <div className="view">
    <header className="topbar">
      <button className="icon-btn" aria-label="Back" onClick={back}><IconBack/></button><h1 className="ellipsis">Open source notices</h1>
    </header>
    <main className="scroll page notices">
      <section>
        <h2 className="section-title">Video playback</h2>
        <p>Kinokoi plays video with mpv and FFmpeg. The native libraries come unchanged from the ARM64 app of mpv-android, release 2026-09-17:</p>
        <p className="muted">{libraries.join(", ")}</p>
        <p>The rest of the mpv-android app is not included. These libraries have their own licenses, which are separate from Kinokoi’s.</p>
      </section>
      <section>
        <h2 className="section-title">mpv</h2>
        <p>Version reported by the library: v0.41.0-1049-g0b7ed670f.</p>
        <p>License and source: <Source path="mpv-player/mpv/tree/0b7ed670f"/></p>
      </section>
      <section>
        <h2 className="section-title">FFmpeg</h2>
        <p>License reported by the libraries: GPL version 3 or later.</p>
        <p>License and source: <Source path="FFmpeg/FFmpeg"/></p>
      </section>
      <section>
        <h2 className="section-title">mpv-android</h2>
        <p>The release the libraries were taken from: <Source path="mpv-android/mpv-android/releases/tag/2026-09-17"/></p>
        <p>The scripts that built them and the other libraries inside them: <Source path="mpv-android/mpv-android/tree/2026-09-17/buildscripts"/></p>
      </section>
      <section>
        <h2 className="section-title">QR code scanner</h2>
        <p>Scanning uses Google Play services and its code scanner library, under Google’s own terms: <a href="https://developers.google.com/ml-kit/terms" target="_blank" rel="noreferrer">developers.google.com/ml-kit/terms</a></p>
      </section>
    </main>
  </div>;
}
