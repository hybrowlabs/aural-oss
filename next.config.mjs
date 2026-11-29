/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  // OPS-1119: Next buffers a request body that passes through its proxy layer and keeps only the first 10 MB by default,
  // so a voice recording larger than that failed to parse in /api/session/upload and was never saved. Keep this equal to
  // the recordings bucket limit (150 MB). The ingress, the storage service and the upload guard carry the same number.
  experimental: {
    proxyClientMaxBodySize: "150mb",
  },
  serverExternalPackages: [
    "pdf-parse",
    "ws",
    "bufferutil",
    "utf-8-validate",
  ],
};

export default nextConfig;
