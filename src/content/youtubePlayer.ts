import type { YouTubeCaptionTrackKind } from "../shared/youtubeSubtitles";

type ActiveCaptionTrack = {
  languageCode: string;
  kind?: YouTubeCaptionTrackKind;
};

export function getCurrentYouTubeVideoId(): string | null {
  return new URL(location.href).searchParams.get("v");
}

export function getNativeSubtitleButton(): HTMLButtonElement | null {
  const button = document.querySelector(".ytp-subtitles-button");

  return button instanceof HTMLButtonElement ? button : null;
}

export function readActiveCaptionTrack(
  video: HTMLVideoElement
): ActiveCaptionTrack | null {
  return (
    readActiveCaptionTrackFromPlayer() ??
    readActiveCaptionTrackFromTextTracks(video)
  );
}

function readActiveCaptionTrackFromPlayer(): ActiveCaptionTrack | null {
  const candidates = [
    document.getElementById("movie_player"),
    document.querySelector(".html5-video-player")
  ];

  for (const candidate of candidates) {
    const getOption = (
      candidate as
        | (Element & { getOption?: (section: string, option: string) => unknown })
        | null
    )?.getOption;

    if (typeof getOption !== "function") {
      continue;
    }

    try {
      const activeTrack = normalizeActiveCaptionTrack(
        getOption.call(candidate, "captions", "track")
      );

      if (activeTrack) {
        return activeTrack;
      }
    } catch {
      // Fall back to textTracks below.
    }
  }

  return null;
}

function readActiveCaptionTrackFromTextTracks(
  video: HTMLVideoElement
): ActiveCaptionTrack | null {
  const textTracks = video.textTracks;

  if (!textTracks) {
    return null;
  }

  for (let index = 0; index < textTracks.length; index += 1) {
    const track = textTracks[index];

    if (track?.mode !== "showing") {
      continue;
    }

    const languageCode = track.language.trim();

    if (languageCode) {
      return { languageCode };
    }
  }

  return null;
}

function normalizeActiveCaptionTrack(track: unknown): ActiveCaptionTrack | null {
  if (typeof track === "string") {
    const languageCode = track.trim();
    return languageCode ? { languageCode } : null;
  }

  if (!track || typeof track !== "object") {
    return null;
  }

  const raw = track as {
    languageCode?: unknown;
    language_code?: unknown;
    lang?: unknown;
    vssId?: unknown;
    kind?: unknown;
  };
  const vssId = readString(raw.vssId);
  const languageCode =
    readString(raw.languageCode) ||
    readString(raw.language_code) ||
    readString(raw.lang) ||
    normalizeLanguageCodeFromVssId(vssId);

  if (!languageCode) {
    return null;
  }

  const kind =
    raw.kind === "asr" || vssId.startsWith("a.")
      ? "asr"
      : raw.kind === "manual"
        ? "manual"
        : undefined;

  return kind ? { languageCode, kind } : { languageCode };
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeLanguageCodeFromVssId(vssId: string): string {
  return vssId.replace(/^a?\./u, "").trim();
}

export function isYouTubeHost(): boolean {
  return location.hostname === "www.youtube.com" || location.hostname === "youtube.com";
}

export function readYouTubePlayerResponse(): unknown {
  const playerResponse = readYouTubePlayerResponseFromPlayer();

  if (playerResponse) {
    return playerResponse;
  }

  const windowPlayerResponse = (
    window as typeof window & { ytInitialPlayerResponse?: unknown }
  ).ytInitialPlayerResponse;

  if (windowPlayerResponse) {
    return windowPlayerResponse;
  }

  return readYouTubePlayerResponseFromScripts();
}

function readYouTubePlayerResponseFromPlayer(): unknown {
  const candidates = [
    document.getElementById("movie_player"),
    document.querySelector(".html5-video-player")
  ];

  for (const candidate of candidates) {
    const getPlayerResponse = (
      candidate as (Element & { getPlayerResponse?: () => unknown }) | null
    )?.getPlayerResponse;

    if (typeof getPlayerResponse !== "function") {
      continue;
    }

    try {
      const playerResponse = getPlayerResponse.call(candidate);

      if (playerResponse && typeof playerResponse === "object") {
        return playerResponse;
      }
    } catch {
      // Fall back to other player response sources below.
    }
  }

  return null;
}

function readYouTubePlayerResponseFromScripts(): unknown {
  for (const script of Array.from(document.querySelectorAll("script"))) {
    const text = script.textContent ?? "";
    const markerIndex = text.indexOf("ytInitialPlayerResponse");

    if (markerIndex < 0) {
      continue;
    }

    const assignmentIndex = text.indexOf("=", markerIndex);
    const objectStart =
      assignmentIndex >= 0 ? text.indexOf("{", assignmentIndex) : -1;

    if (objectStart < 0) {
      continue;
    }

    const jsonText = extractJsonObjectAt(text, objectStart);

    if (!jsonText) {
      continue;
    }

    try {
      const parsed = JSON.parse(jsonText);

      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Keep scanning other scripts: YouTube may include non-JSON assignments.
    }
  }

  return null;
}

function extractJsonObjectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }

    if (char === "\"") {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;

      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
  }

  return null;
}
