import { describe, expect, test } from "bun:test";
import { createS3BlobStore } from "../src/s3";

// A download signed by the bucket named the file in ASCII only, so "Orçamento março.xlsx" left as
// "Or_amento mar_o.xlsx" with S3, R2 or MinIO, while the server's own download kept the name.
const store = createS3BlobStore(
  {
    endpoint: "https://s3.us-east-1.amazonaws.com",
    region: "us-east-1",
    bucket: "b",
    accessKeyId: "AKIATEST",
    secretAccessKey: "secret",
    pathStyle: true,
  },
  { now: () => new Date("2026-12-17T12:00:00Z") },
);
const dispositionOf = async (filename: string) => {
  const url = (await store.signedUrl("k", { expiresInSeconds: 60, filename })) ?? "";
  return new URL(url).searchParams.get("response-content-disposition");
};

describe("S3 signed download names", () => {
  test("keeps accents and other scripts in filename*, with an ASCII fallback", async () => {
    expect(await dispositionOf("Orçamento março.xlsx")).toBe(
      `attachment; filename="Or_amento mar_o.xlsx"; filename*=UTF-8''Or%C3%A7amento%20mar%C3%A7o.xlsx`,
    );
    expect(await dispositionOf("報告書.pdf")).toContain("filename*=UTF-8''%E5%A0%B1%E5%91%8A%E6%9B%B8.pdf");
  });

  test("quotes, backslashes, semicolons and line breaks can't break the header", async () => {
    const d = (await dispositionOf('a"b\\c;d\r\ne (1).txt')) ?? "";
    expect(d).not.toMatch(/[\r\n]/);
    expect(d).toContain('filename="a_b_c_d__e (1).txt"');
    expect(d).toContain("filename*=UTF-8''a%22b%5Cc%3Bd%0D%0Ae%20%281%29.txt");
  });

  test("no name, no disposition", async () => {
    const url = (await store.signedUrl("k", { expiresInSeconds: 60 })) ?? "";
    expect(new URL(url).searchParams.has("response-content-disposition")).toBe(false);
  });
});
