// The last picture of each device, so the list and the switcher show the machine's own
// screen. It is kept in this app's (or browser's) local storage only and never sent anywhere.
export interface LastScreen {
  // When the device was last used, in ms.
  at: number;
  // A JPEG data URL, or "" when there is no picture.
  image: string;
}
type Picture = HTMLVideoElement | HTMLCanvasElement;

const PREFIX = "gome-remote:screen:";
const MAX_WIDTH = 1120;

export function lastScreen(id: string): LastScreen | undefined {
  try {
    return JSON.parse(localStorage.getItem(PREFIX + id)!) ?? undefined;
  } catch {
    return undefined;
  }
}

function store(id: string, screen: LastScreen) {
  try {
    localStorage.setItem(PREFIX + id, JSON.stringify(screen));
  } catch {
    // Storage full or refused: the list falls back to the device's icon.
  }
}

export function saveScreen(id: string, picture: Picture | undefined) {
  const width =
    picture && "videoWidth" in picture ? picture.videoWidth : picture?.width;
  const height =
    picture && "videoHeight" in picture ? picture.videoHeight : picture?.height;
  if (!picture || !width || !height)
    return store(id, { at: Date.now(), image: lastScreen(id)?.image ?? "" });
  const scale = Math.min(1, MAX_WIDTH / width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas
    .getContext("2d")!
    .drawImage(picture, 0, 0, canvas.width, canvas.height);
  store(id, { at: Date.now(), image: canvas.toDataURL("image/jpeg", 0.7) });
}

// Deleted devices leave nothing behind.
export function keepScreens(ids: string[]) {
  for (const key of Object.keys(localStorage))
    if (key.startsWith(PREFIX) && !ids.includes(key.slice(PREFIX.length)))
      localStorage.removeItem(key);
}
