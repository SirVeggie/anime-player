import type { ReactNode } from "react";

function Svg({ children, size = 24 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const IconBack = () => <Svg><path d="M15 18l-6-6 6-6" /></Svg>;
export const IconChevron = () => <Svg><path d="M6 9l6 6 6-6" /></Svg>;
export const IconFolder = () => (
  <Svg><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></Svg>
);
export const IconPlus = () => <Svg><path d="M12 5v14M5 12h14" /></Svg>;
export const IconRefresh = () => (
  <Svg><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" /></Svg>
);
export const IconTrash = () => (
  <Svg><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" /></Svg>
);
export const IconPlay = ({ size }: { size?: number }) => (
  <svg width={size ?? 24} height={size ?? 24} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z" />
  </svg>
);
export const IconPause = ({ size }: { size?: number }) => (
  <svg width={size ?? 24} height={size ?? 24} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <rect x="6" y="5" width="4" height="14" rx="1.2" />
    <rect x="14" y="5" width="4" height="14" rx="1.2" />
  </svg>
);
export const IconReplay = () => (
  <Svg><path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5" /><text x="12" y="15.5" fontSize="7" fill="currentColor" stroke="none" textAnchor="middle" fontFamily="Roboto, sans-serif" fontWeight="700">10</text></Svg>
);
export const IconForward = () => (
  <Svg><path d="M21 12a9 9 0 1 1-3-6.7M21 4v5h-5" /><text x="12" y="15.5" fontSize="7" fill="currentColor" stroke="none" textAnchor="middle" fontFamily="Roboto, sans-serif" fontWeight="700">10</text></Svg>
);
export const IconFast = () => (
  <Svg><path d="M4 6l8 6-8 6zM12 6l8 6-8 6z" fill="currentColor" /></Svg>
);
export const IconSubtitles = () => (
  <Svg><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 13h4M13 13h4M7 16h7" /></Svg>
);
export const IconAudio = () => (
  <Svg><path d="M11 5L6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" /></Svg>
);
export const IconCheck = () => <Svg><path d="M5 12l5 5 9-10" /></Svg>;
export const IconNext = () => (
  <Svg><path d="M6 5l9 7-9 7zM18 5v14" /></Svg>
);
export const IconClose = () => <Svg><path d="M6 6l12 12M18 6L6 18" /></Svg>;
export const IconInfo = () => <Svg><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7v1" /></Svg>;

export const IconDownload = () => <Svg><path d="M12 4v11M7 11l5 5 5-5M5 20h14" /></Svg>;
export const IconClock = () => <Svg><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></Svg>;
export const IconSort = () => <Svg><path d="M7 5v14M3.5 15.5L7 19l3.5-3.5M13 6h8M13 12h6M13 18h4" /></Svg>;
export const IconSearch = () => <Svg><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4.5 4.5" /></Svg>;
export const IconLibrary = () => <Svg><rect x="3" y="4" width="7" height="16" rx="1.5" /><rect x="14" y="4" width="7" height="16" rx="1.5" /></Svg>;
export const IconStorage = () => <Svg><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01M7 16.5h.01" /></Svg>;
export const IconSettings = () => <Svg><path d="M4 7h9M19 7h1M4 17h1M11 17h9" /><circle cx="16" cy="7" r="2.6" /><circle cx="8" cy="17" r="2.6" /></Svg>;
