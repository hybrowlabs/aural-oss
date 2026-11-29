/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  // OPS-1119: Next buffers a request body that passes through its proxy layer and keeps only the first 10 MB by default,
  // so a voice recording larger than that failed to parse in /api/session/upload and was never saved. The limit here is
  // the largest recording (150 MiB) plus about 5 MiB of multipart overhead. The ingress, the storage service, the upload
  // guard and the recordings bucket carry the same 150 MiB file limit.
  experimental: {
    proxyClientMaxBodySize: "155mb",
  },
  serverExternalPackages: [
    "pdf-parse",
    "ws",
    "bufferutil",
    "utf-8-validate",
  ],
};

export default nextConfig;
