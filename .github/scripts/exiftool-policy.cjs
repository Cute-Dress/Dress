// Policy audited against ExifTool 13.69, commit 1d9781837a899e285f3ee4a44929e0bfda5d1abf.
// XMP.pm:4036-4043 repairs a missing/extra trailing slash only when the
// resulting URI matches a known namespace, then continues normal tag extraction.
const diagnostic = key => /(?:^|:)(?:Error|Warning)$/i.test(key);
function classify(key, value) {
  if (!diagnostic(key)) return null;
  if (/^ExifTool:(?:Copy\d+:)?Warning$/.test(key) && typeof value === 'string' && !/[\r\n]/.test(value) &&
      /^\[minor\] Fixed incorrect URI for xmlns:[A-Za-z_][A-Za-z0-9_.-]*$/.test(value)) {
    return 'repaired-namespace';
  }
  // Unknown warnings and every Error remain blocking. No substring/minor bypass.
  return 'blocking';
}
module.exports = { diagnostic, classify };
