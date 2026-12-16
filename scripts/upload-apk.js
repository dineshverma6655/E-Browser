// Puts the Android app (APK) into your R2 bucket so the web app can offer it for download (/api/apk).
//   npm run apk:upload -- path/to/app.apk
// Uses the R2_* values from .env. The object is private: the web app hands out short-lived signed links.
require('dotenv').config({ path: ['.env.local', '.env'], quiet: true });
const fs = require('fs');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const file = process.argv[2];
const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
const Key = process.env.APK_R2_KEY || 'app/e-browser.apk';

if (!file || !fs.existsSync(file)) {
  console.error('Usage: npm run apk:upload -- path/to/app.apk');
  process.exit(1);
}
if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) {
  console.error('Set the R2_* values in .env first.');
  process.exit(1);
}

const size = fs.statSync(file).size;
const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

console.log(`Uploading ${file} (${(size / 1048576).toFixed(1)} MB) to ${R2_BUCKET}/${Key} ...`);
s3.send(
  new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key,
    Body: fs.createReadStream(file),
    ContentLength: size,
    ContentType: 'application/vnd.android.package-archive',
  })
)
  .then(() => console.log('Done. The Download button on the web start page will now work (after the web app is deployed with /api/apk).'))
  .catch((e) => {
    console.error('Failed:', e.message);
    process.exit(1);
  });
