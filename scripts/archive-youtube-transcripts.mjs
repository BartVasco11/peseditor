import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { createPresignedPutUrl, headBackblazeObject } from "../lib/storage/backblaze-b2.ts";

const EXPECTED_BRANCH = "chore/archive-youtube-transcripts-20261222";

function channelSlug(value: string) {
  return (
    String(value || "unknown")
      .normalize("NFKD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "unknown"
  );
}

async function authorizeB2(keyId: string, applicationKey: string) {
  const response = await fetch("https://api.backblazeb2.com/b2api/v4/b2_authorize_account", {
    headers: {
      Authorization: "Basic " + Buffer.from(keyId + ":" + applicationKey).toString("base64"),
    },
    cache: "no-store",
  });
  if (!response.ok) throw new Error("B2 authorization failed with HTTP " + response.status);
  const result = await response.json() as {
    authorizationToken?: string;
    apiInfo?: { storageApi?: { downloadUrl?: string; allowed?: {
      capabilities?: string[];
      namePrefix?: string | null;
      buckets?: Array<{ name?: string; bucketName?: string; id?: string; bucketId?: string }>;
    } } };
  };
  const storage = result.apiInfo?.storageApi;
  if (!result.authorizationToken || !storage?.downloadUrl) {
    throw new Error("B2 authorization response is incomplete.");
  }
  const allowed = storage.allowed || {};
  return {
    authorizationToken: result.authorizationToken,
    downloadUrl: storage.downloadUrl,
    capabilities: allowed.capabilities || [],
    namePrefix: allowed.namePrefix || null,
    buckets: allowed.buckets || [],
  };
}

async function verifyReadback(
  objectKey: string,
  expectedSha256: string,
  expectedBytes: number,
  readAuth: { authorizationToken: string; downloadUrl: string },
  bucket: string,
) {
  const encodedKey = objectKey.split("/").map(encodeURIComponent).join("/");
  const url =
    readAuth.downloadUrl.replace(/\/$/, "") +
    "/file/" + encodeURIComponent(bucket) + "/" + encodedKey;
  const response = await fetch(url, {
    headers: { Authorization: readAuth.authorizationToken },
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error("B2 readback failed with HTTP " + response.status);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== expectedBytes || sha256 !== expectedSha256) {
    throw new Error("B2 readback SHA-256 or byte count mismatch.");
  }
  return { bytes: bytes.length, sha256 };
}

async function main() {
  if (
    process.env.VERCEL_ENV !== "preview" ||
    process.env.VERCEL_GIT_COMMIT_REF !== EXPECTED_BRANCH ||
    process.env.ARCHIVE_YOUTUBE_TRANSCRIPTS !== "1"
  ) {
    console.log("Skipping one-time B2 transcript archive outside the authorized Preview branch.");
    return;
  }

  const mongoUri = process.env.MONGODB_URI;
  const bucket = process.env.BACKBLAZE_B2_BUCKET;
  const writeKeyId = process.env.BACKBLAZE_B2_KEY_ID;
  const writeApplicationKey = process.env.BACKBLAZE_B2_APPLICATION_KEY;
  const readKeyId = process.env.BACKBLAZE_B2_READ_KEY_ID;
  const readApplicationKey = process.env.BACKBLAZE_B2_READ_APPLICATION_KEY;
  if (!mongoUri || !bucket || !writeKeyId || !writeApplicationKey || !readKeyId || !readApplicationKey) {
    throw new Error("MongoDB and separate Backblaze write/read credentials are required.");
  }

  const writeAuth = await authorizeB2(writeKeyId, writeApplicationKey);
  const writeCapabilities = new Set(writeAuth.capabilities);
  const bucketAllowed = writeAuth.buckets.some((item) => item.name === bucket || item.bucketName === bucket);
  if (
    !writeCapabilities.has("writeFiles") ||
    !bucketAllowed ||
    writeAuth.namePrefix !== "pes-cerebro/" ||
    ["deleteFiles", "deleteKeys", "writeKeys", "deleteBuckets"].some((cap) => writeCapabilities.has(cap))
  ) {
    throw new Error("B2 write key is not restricted to BackblazePES/pes-cerebro/ or has destructive capabilities.");
  }

  const readAuth = await authorizeB2(readKeyId, readApplicationKey);
  const readCapabilities = new Set(readAuth.capabilities);
  if (
    !readCapabilities.has("readFiles") ||
    ["writeFiles", "deleteFiles", "writeKeys", "deleteKeys", "writeBuckets"].some((cap) => readCapabilities.has(cap))
  ) {
    throw new Error("B2 read key is not read-only.");
  }

  const client = new MongoClient(mongoUri, {
    appName: "PES-Cerebro-YouTube-Transcript-Archive",
    serverSelectionTimeoutMS: 15000,
    connectTimeoutMS: 15000,
  });

  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const audit = {
    runId,
    branch: EXPECTED_BRANCH,
    startedAt,
    finishedAt: null as string | null,
    totalPending: 0,
    uploaded: 0,
    alreadyPresent: 0,
    failed: 0,
    readbackVerified: 0,
    writeKeyRestricted: true,
    readKeyReadOnly: true,
    items: [] as Array<Record<string, unknown>>,
  };

  try {
    await client.connect();
    const db = client.db("PES");
    const manifest = db.collection("youtube_transcript_archive_manifest");
    const documents = db.collection("football_document_ingestion");
    const pending = await manifest
      .find({
        transcriptStatus: { $in: ["transcribed", "transcribed_auto"] },
        archiveStatus: { $ne: "archived" },
      })
      .sort({ updatedAt: 1 })
      .toArray();

    audit.totalPending = pending.length;
    console.log("B2_ARCHIVE_START", JSON.stringify({ runId, pending: pending.length }));

    for (const item of pending) {
      const videoId = String(item.videoId || "");
      const documentId = String(item.documentId || "");
      const priorBundleObjectKey =
        item.archiveBundleObjectKey ||
        (String(item.archiveObjectKey || "").endsWith(".jsonl.gz") ? item.archiveObjectKey : null);
      const priorBundleSha256 =
        item.archiveBundleSha256 ||
        (priorBundleObjectKey && item.archiveObjectKey === priorBundleObjectKey ? item.archiveSha256 : null);
      const priorBundleStatus =
        item.archiveBundleStatus ||
        (item.archiveStatus === "bundle_readback_verified" ? "bundle_readback_verified" : null);
      try {
        if (!videoId || !documentId || !/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
          throw new Error("Transcript manifest is missing a valid videoId or documentId.");
        }

        const doc = await documents.findOne(
          { documentId },
          { projection: { title: 1, content: 1, contentHash: 1, sourceUrl: 1 } },
        );

        if (!doc || typeof doc.content !== "string" || !doc.content.trim()) {
          throw new Error("Transcript content document is missing or empty.");
        }
        if (!item.contentHash || doc.contentHash !== item.contentHash) {
          throw new Error("Transcript contentHash does not match the archive manifest.");
        }

        const archivedAt = new Date().toISOString();
        const archive = {
          schemaVersion: 1,
          archivedAt,
          source: {
            videoId,
            url: item.url || doc.sourceUrl || "",
            title: item.title || doc.title || "",
            channel: item.channel || "",
            language: item.language || "und",
            captionType: item.captionType || "unknown",
            sourceProvider: item.sourceProvider || "tubealfred",
            sourceKind: item.sourceKind || "youtube_transcript",
            transcriptStatus: item.transcriptStatus,
            sourceFile: item.sourceFile || "",
            corpus: item.corpus || "football_language",
            segmentCount: item.segmentCount ?? null,
            documentId,
            contentHash: item.contentHash,
          },
          transcript: doc.content,
        };

        const body = JSON.stringify(archive, null, 2);
        const archiveSha256 = createHash("sha256").update(body, "utf8").digest("hex");
        const year = new Date(item.updatedAt || archivedAt).getUTCFullYear();
        const objectKey =
          "pes-cerebro/source-archives/youtube-transcripts/" +
          year +
          "/" +
          channelSlug(item.channel) +
          "/" +
          videoId +
          ".json";

        const existing = await headBackblazeObject(objectKey);
        if (
          existing &&
          existing.sha256 === archiveSha256 &&
          existing.contentLength === Buffer.byteLength(body, "utf8")
        ) {
          const readback = await verifyReadback(objectKey, archiveSha256, existing.contentLength, readAuth, bucket);
          const verifiedAt = new Date().toISOString();
          await manifest.updateOne(
            { _id: item._id },
            {
              $set: {
                archiveStatus: "archived",
                archiveObjectKey: objectKey,
                archiveSha256,
                archiveSizeBytes: existing.contentLength,
                archiveContentType: existing.contentType || "application/json",
                archiveBundleObjectKey: priorBundleObjectKey,
                archiveBundleSha256: priorBundleSha256,
                archiveBundleStatus: priorBundleStatus,
                archiveReadbackSha256: readback.sha256,
                archiveReadbackBytes: readback.bytes,
                archiveReadbackVerifiedAt: verifiedAt,
                archiveVerificationMethod: "B2 GET using separate readFiles-only key; SHA-256 and byte count match",
                archiveVerifiedAt: verifiedAt,
                archiveRunId: runId,
                archiveError: null,
                updatedAt: verifiedAt,
              },
            },
          );
          audit.alreadyPresent += 1;
          audit.readbackVerified += 1;
          audit.items.push({
            videoId,
            title: item.title,
            status: "already_present_and_readback_verified",
            objectKey,
            readbackVerified: true,
            readbackSha256: readback.sha256,
            readbackBytes: readback.bytes,
          });
          console.log("B2_ARCHIVE_ALREADY_PRESENT_AND_READBACK_VERIFIED", videoId);
          continue;
        }

        await manifest.updateOne(
          { _id: item._id },
          {
            $set: {
              archiveStatus: "uploading",
              archiveObjectKey: objectKey,
              archiveSha256,
              archiveBundleObjectKey: priorBundleObjectKey,
              archiveBundleSha256: priorBundleSha256,
              archiveBundleStatus: priorBundleStatus,
              archiveRunId: runId,
              archiveAttemptAt: new Date().toISOString(),
              archiveError: null,
            },
          },
        );

        const upload = createPresignedPutUrl({
          objectKey,
          contentType: "application/json",
          sha256: archiveSha256,
          expiresInSeconds: 3600,
        });

        const response = await fetch(upload.url, {
          method: "PUT",
          headers: upload.requiredHeaders,
          body,
        });

        if (!response.ok) {
          const responseText = await response.text().catch(() => "");
          throw new Error(
            "B2 upload failed with HTTP " +
              response.status +
              (responseText ? ": " + responseText.slice(0, 240) : ""),
          );
        }

        const head = await headBackblazeObject(objectKey);
        const expectedBytes = Buffer.byteLength(body, "utf8");
        if (
          !head ||
          head.sha256 !== archiveSha256 ||
          head.contentLength !== expectedBytes
        ) {
          throw new Error("B2 HEAD verification did not match uploaded size and SHA-256.");
        }
        const readback = await verifyReadback(objectKey, archiveSha256, expectedBytes, readAuth, bucket);
        const verifiedAt = new Date().toISOString();

        await manifest.updateOne(
          { _id: item._id },
          {
            $set: {
              archiveStatus: "archived",
              archiveObjectKey: objectKey,
              archiveSha256,
              archiveSizeBytes: head.contentLength,
              archiveContentType: head.contentType || "application/json",
              archiveBundleObjectKey: priorBundleObjectKey,
              archiveBundleSha256: priorBundleSha256,
              archiveBundleStatus: priorBundleStatus,
              archiveReadbackSha256: readback.sha256,
              archiveReadbackBytes: readback.bytes,
              archiveReadbackVerifiedAt: verifiedAt,
              archiveVerificationMethod: "B2 GET using separate readFiles-only key; SHA-256 and byte count match",
              archiveUploadedAt: verifiedAt,
              archiveVerifiedAt: verifiedAt,
              archiveRunId: runId,
              archiveError: null,
              updatedAt: verifiedAt,
            },
          },
        );

        audit.uploaded += 1;
        audit.readbackVerified += 1;
        audit.items.push({
          videoId,
          title: item.title,
          status: "uploaded_and_readback_verified",
          objectKey,
          bytes: head.contentLength,
          sha256: archiveSha256,
          readbackVerified: true,
          readbackSha256: readback.sha256,
          readbackBytes: readback.bytes,
        });
        console.log("B2_ARCHIVE_READBACK_VERIFIED", videoId, head.contentLength);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown archive error.";
        await manifest.updateOne(
          { _id: item._id },
          {
            $set: {
              archiveStatus: "failed_b2_upload",
              archiveRunId: runId,
              archiveAttemptAt: new Date().toISOString(),
              archiveError: message.slice(0, 500),
              updatedAt: new Date().toISOString(),
            },
          },
        );
        audit.failed += 1;
        audit.items.push({ videoId, title: item.title, status: "failed", error: message });
        console.error("B2_ARCHIVE_FAILED", videoId, message);
      }
    }

    audit.finishedAt = new Date().toISOString();
    await db.collection("youtube_transcript_archive_audit").insertOne(audit);
    console.log(
      "B2_ARCHIVE_SUMMARY",
      JSON.stringify({
        runId,
        totalPending: audit.totalPending,
        uploaded: audit.uploaded,
        alreadyPresent: audit.alreadyPresent,
        readbackVerified: audit.readbackVerified,
        writeKeyRestricted: audit.writeKeyRestricted,
        readKeyReadOnly: audit.readKeyReadOnly,
        failed: audit.failed,
      }),
    );

    if (audit.failed > 0) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error("B2_ARCHIVE_FATAL", error instanceof Error ? error.message : "Unknown error.");
  process.exitCode = 1;
});
