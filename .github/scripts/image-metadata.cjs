// Shared read-only metadata policy for PR checks and pre-push verification.
const { execFile: defaultExecFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const HIGH_SENS_ARGS = [
  '-GPS:GPSLatitude', '-GPS:GPSLongitude', '-GPS:GPSAltitude',
  '-GPS:GPSDateStamp', '-GPS:GPSTimeStamp',
  '-GPS:GPSSpeed', '-GPS:GPSTrack', '-GPS:GPSImgDirection',
  // XMP stores its own GPS copy; EXIF's GPS group does not include these tags.
  '-XMP-exif:GPSLatitude', '-XMP-exif:GPSLongitude', '-XMP-exif:GPSAltitude',
  '-XMP-exif:GPSDateTime', '-XMP-exif:GPSSpeed', '-XMP-exif:GPSTrack',
  '-XMP-exif:GPSImgDirection', '-XMP-exif:GPSDestLatitude', '-XMP-exif:GPSDestLongitude',
  '-IPTC:City', '-IPTC:Country-PrimaryLocationName',
  '-IPTC:Sub-location', '-IPTC:Province-State',
  '-XMP-photoshop:City', '-XMP-photoshop:Country', '-XMP-photoshop:State',
  '-XMP-iptcCore:CreatorWorkEmail', '-XMP-iptcCore:CreatorWorkTelephone',
  '-XMP-iptcCore:CreatorCity', '-XMP-iptcCore:CreatorCountry',
  '-XMP-iptcCore:CreatorPostalCode',
];
const { diagnostic, classify } = require('./exiftool-policy.cjs');

async function inspect(localFile, { execFile = defaultExecFile, exiftool = '/usr/bin/exiftool' } = {}) {
  const { stdout, stderr } = await promisify(execFile)(exiftool, [
    '-config', '', '-j', '-G1:4', '-ExifToolVersion', '-FileType', '-MIMEType', '-Warning', '-Error',
    ...HIGH_SENS_ARGS, '--', localFile,
  ], { encoding: 'utf8', timeout: 10000, maxBuffer: 512 * 1024, env: { PATH: '/usr/bin:/bin' } });
  const result = JSON.parse(stdout);
  const tags = result?.[0];
  if (stderr.trim() || !Array.isArray(result) || result.length !== 1 ||
      !tags || typeof tags !== 'object' || Array.isArray(tags) ||
      tags.SourceFile !== localFile.split(path.sep).join('/') || !tags['File:FileType'] ||
      !/^image\//.test(tags['File:MIMEType'] || '') ||
      Object.entries(tags).some(([key, value]) => classify(key, value) === 'blocking')) {
    throw new Error('ExifTool could not reliably parse this image.');
  }
  const populated = value => Array.isArray(value) ? value.some(populated) :
    value !== null && !/^(?:undef|00:00:00)?$/.test(String(value).trim());
  const controls = new Set(['SourceFile', 'File:FileType', 'File:MIMEType', 'ExifTool:ExifToolVersion']);
  return Object.entries(tags).some(([key, value]) =>
    !controls.has(key) && !diagnostic(key) && populated(value));
}

module.exports = { inspect };
