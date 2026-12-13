export function sanitizeForFacebook(caption: string, forbiddenTerms: string[] = []): string {
  const defaultTerms = [
    "maths_check.py",
    "Flow generation",
    "rejected and is not used",
    "codex-result.json",
    "publish-ready",
    "qa-report",
    "review_sheets",
  ];
  const terms = [...new Set([...defaultTerms, ...forbiddenTerms])];

  const cleanedLines = caption
    .split(/\r?\n/)
    .map((line) => {
      // Remove lines that are purely source/reference links or internal notes
      if (/^\s*(source|fuente|fonte|sources)\s*:/i.test(line)) return "";
      for (const term of terms) {
        if (line.toLowerCase().includes(term.toLowerCase())) {
          return "";
        }
      }
      // Strip any raw http(s):// URLs inline
      let s = line.replace(/https?:\/\/\S+/gi, "").replace(/\s{2,}/g, " ").trim();
      return s;
    })
    .filter((line, idx, arr) => {
      if (line === "" && (idx === 0 || arr[idx - 1] === "")) return false;
      return true;
    });

  return cleanedLines.join("\n").trim();
}

export function formatForYouTube(params: {
  caption: string;
  chapters?: string | null;
  sources?: string[];
  hashtags?: string[];
  disclosure?: string;
}): string {
  const parts: string[] = [];
  if (params.caption.trim()) parts.push(params.caption.trim());
  if (params.chapters && params.chapters.trim()) {
    parts.push(`Chapters:\n${params.chapters.trim()}`);
  }
  if (params.sources && params.sources.length > 0) {
    parts.push(`Sources:\n${params.sources.map((s) => `- ${s}`).join("\n")}`);
  }
  if (params.disclosure && params.disclosure.trim()) {
    parts.push(`Disclosure: ${params.disclosure.trim()}`);
  }
  if (params.hashtags && params.hashtags.length > 0) {
    parts.push(params.hashtags.join(" "));
  }
  return parts.join("\n\n").trim();
}

export function formatForMirror(params: {
  platform: string;
  caption: string;
  youtubeUrl?: string | null;
  hashtags?: string[];
  forbiddenTerms?: string[];
}): { mainText: string; replyText?: string } {
  if (params.platform === "facebook") {
    return { mainText: sanitizeForFacebook(params.caption, params.forbiddenTerms) };
  }
  const base = sanitizeForFacebook(params.caption, params.forbiddenTerms);
  const tags = (params.hashtags || []).slice(0, 5).join(" ");
  if (params.platform === "threads" || params.platform === "bluesky") {
    const mainText = [base.slice(0, 380), tags].filter(Boolean).join("\n\n");
    const replyText = params.youtubeUrl ? `Watch in full on YouTube: ${params.youtubeUrl}` : undefined;
    return { mainText, replyText };
  }
  return { mainText: [base, tags].filter(Boolean).join("\n\n") };
}
