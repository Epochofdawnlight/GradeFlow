// Embed the 阅流 (GradeFlow) mark + version info into the app exe after
// electron-builder packs the app. electron-builder's own rcedit step extracts
// winCodeSign into a cache dir that this Windows environment cannot create
// symlinks in, so we run rcedit directly here (build/tools/rcedit-x64.exe).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') {
    return;
  }
  const exePath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.exe`,
  );
  if (!fs.existsSync(exePath)) {
    return;
  }
  const projectDir = context.packager.projectDir;
  const rcedit = path.join(projectDir, 'build', 'tools', 'rcedit-x64.exe');
  const icon = path.join(projectDir, 'build', 'icons', 'icon.ico');
  const version = context.packager.appInfo.version;
  if (!fs.existsSync(rcedit) || !fs.existsSync(icon)) {
    console.warn('[afterPack] rcedit or icon.ico is missing; skip icon embedding');
    return;
  }
  execFileSync(
    rcedit,
    [
      exePath,
      '--set-icon',
      icon,
      '--set-file-version',
      version,
      '--set-product-version',
      version,
      '--set-version-string',
      'ProductName',
      '阅流',
      '--set-version-string',
      'FileDescription',
      '阅流 GradeFlow',
      '--set-version-string',
      'CompanyName',
      '阅流',
      '--set-version-string',
      'OriginalFilename',
      '阅流.exe',
      '--set-version-string',
      'InternalName',
      'GradeFlow',
    ],
    { stdio: 'pipe' },
  );
  console.log(`[afterPack] embedded 阅流/GradeFlow icon/version into ${exePath}`);
};
