/** 将 data: URL 直接解码为 Blob，避免在 CSP connect-src 未放行 data: 时使用 fetch。 */
export function dataUrlToBlob(dataUrl: string): Blob {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) throw new Error("Invalid data URL");
    const header = dataUrl.slice(5, comma);
    const payload = dataUrl.slice(comma + 1);
    const mime = header.split(";")[0]?.trim() || "application/octet-stream";
    if (!/;base64/i.test(header)) {
        return new Blob([decodeURIComponent(payload)], { type: mime });
    }
    const binary = atob(payload.replace(/\s/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}
