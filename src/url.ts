export const parseTargetUrl = (raw: string | undefined): URL | null => {
  if (!raw) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  return url.protocol === "https:" || url.protocol === "http:" ? url : null;
};
