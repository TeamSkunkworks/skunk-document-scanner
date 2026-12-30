import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const publicFiles = ['manifest.webmanifest', 'scan.svg', 'scan-192.png', 'scan-512.png'];

const MIT_LICENSE_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const APACHE_2_LICENSE_TEXT = `                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or
      Object form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "{}"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright {yyyy} {name of copyright owner}

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.`;

const OCR_MODEL_ATTRIBUTION = [
  'Upstream repository: https://github.com/naptha/tessdata (LICENSE: Apache License, Version 2.0)',
  'Source traineddata: https://github.com/tesseract-ocr/tessdata and https://github.com/tesseract-ocr/tessdata_best (Apache-2.0)',
].join('\n');

function buildThirdPartyNotices(rootDir) {
  const lock = JSON.parse(readFileSync(join(rootDir, 'package-lock.json'), 'utf8'));
  const entries = [];
  for (const [pkgPath, info] of Object.entries(lock.packages ?? {})) {
    if (!pkgPath || info.dev) continue;
    const name = pkgPath.replace(/^node_modules\//, '');
    const dir = join(rootDir, pkgPath);
    let source = info.resolved || '';
    try {
      const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const repo = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url;
      source = meta.homepage || repo || source;
    } catch {}
    let noticeFiles = [];
    if (existsSync(dir)) {
      noticeFiles = readdirSync(dir)
        .filter((f) => /^(licen[sc]e|notice|copying|copyright)/i.test(f))
        .sort();
    }
    const texts = noticeFiles.map((f) => ({
      file: f,
      content: readFileSync(join(dir, f), 'utf8').trim(),
    }));
    if (!texts.length) {
      const parts = [
        `No license or copyright notice file was included in the ${name}@${info.version} package (declared license: ${info.license || 'UNKNOWN'}).`,
      ];
      if (name === '@tesseract.js-data/eng' || name === '@tesseract.js-data/kor') {
        parts.push(OCR_MODEL_ATTRIBUTION);
        parts.push(`Upstream traineddata license text (Apache-2.0):\n\n${APACHE_2_LICENSE_TEXT}`);
      }
      if (info.license === 'MIT') {
        parts.push(`Declared license text (MIT):\n\n${MIT_LICENSE_TEXT}`);
      }
      texts.push({
        file: 'NOTICE',
        content: parts.join('\n\n'),
      });
    }
    entries.push({ name, version: info.version, license: info.license || 'UNKNOWN', source, texts });
  }
  const leptonicaVersion = '4af068b56a9674da915debea4ed7e1b9885b17e8';
  const leptonicaSource = `https://github.com/DanBloomberg/leptonica/tree/${leptonicaVersion}`;
  const leptonicaLicense = readFileSync(join(rootDir, 'third-party/leptonica-license.txt'), 'utf8').replaceAll('\r\n', '\n');
  entries.push({
    name: 'Leptonica',
    version: leptonicaVersion,
    license: 'BSD-style (2-Clause)',
    source: leptonicaSource,
    texts: [{
      file: 'leptonica-license.txt',
      content: [
        'Linked into the tesseract.js-core OCR WebAssembly binary.',
        `Upstream source: ${leptonicaSource}`,
        'Tesseract.js-core build: https://github.com/naptha/tesseract.js-core/blob/acffef2b66eb44a31df297e11d905f4b39001068/build-scripts/build-leptonica.sh',
        '',
        leptonicaLicense,
      ].join('\n'),
    }],
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const lines = [
    'THIRD-PARTY SOFTWARE NOTICES AND INFORMATION',
    '==============================================',
    '',
    'This distribution includes third-party code, OCR models, WebAssembly binaries,',
    'and fonts. Each component is listed below with its version, license, and source.',
    '',
    ...entries.map((e) => `- ${e.name}@${e.version} (${e.license})${e.source ? ` — ${e.source}` : ''}`),
    '',
  ];

  for (const e of entries) {
    if (!e.texts.length) continue;
    lines.push('='.repeat(72));
    lines.push(`${e.name}@${e.version} (${e.license})`);
    lines.push('='.repeat(72));
    for (const t of e.texts) {
      if (e.texts.length > 1) lines.push(`[${t.file}]`);
      lines.push(t.content, '');
    }
  }
  return `${lines.join('\n')}\n`;
}

export default defineConfig({
  base: './',
  build: { assetsInlineLimit: 0 },
  plugins: [{
    name: 'scanner-offline',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const fontNotice = readFileSync(new URL('./node_modules/@expo-google-fonts/gowun-dodum/LICENSE_FONT', import.meta.url));
        this.emitFile({ type: 'asset', fileName: 'licenses/gowun-dodum.txt', source: fontNotice });
        const thirdPartyNotices = buildThirdPartyNotices(fileURLToPath(new URL('.', import.meta.url)));
        this.emitFile({ type: 'asset', fileName: 'licenses/third-party-notices.txt', source: thirdPartyNotices });
        const names = Object.keys(bundle).sort();
        const generatedAssets = {
          'licenses/gowun-dodum.txt': fontNotice,
          'licenses/third-party-notices.txt': thirdPartyNotices,
        };
        const allFiles = [...new Set(['index.html', ...publicFiles, ...Object.keys(generatedAssets), ...names])];
        const bundleEntryName = (file) => bundle[file]?.name ?? file.split('/').pop() ?? file;
        const normalizedModulePath = (value) => String(value ?? '').replaceAll('\\', '/');
        const chunkModulePaths = (entry) => [
          normalizedModulePath(entry?.facadeModuleId),
          ...Object.keys(entry?.modules ?? {}).map((modulePath) => normalizedModulePath(modulePath)),
        ];
        const isPdfLibChunk = (entry) => entry?.type === 'chunk' && chunkModulePaths(entry).some((path) => path.includes('/pdf-lib/') && !path.includes('/@pdf-lib/'));
        const isFontkitChunk = (entry) => entry?.type === 'chunk' && chunkModulePaths(entry).some((path) => path.includes('/@pdf-lib/fontkit/'));
        const isPakoChunk = (entry) => entry?.type === 'chunk' && chunkModulePaths(entry).some((path) => path.includes('/pako/'));
        const isPdfImportChunk = (entry) => entry?.type === 'chunk' && chunkModulePaths(entry).some((path) => path.includes('/pdfjs-dist/') || path.endsWith('/src/vision/pdf-import.js'));
        const optionalGroupsFor = (file) => {
          const entry = bundle[file];
          const name = bundleEntryName(file);
          if (!entry) return [];
          if (name === 'kor.traineddata.gz') return ['ocr-kor'];
          if (name === 'eng.traineddata.gz') return ['ocr-eng'];
          if (name === 'tesseract-core-lstm.wasm.js' || name === 'worker.min.js') return ['ocr-kor', 'ocr-eng'];
          const groups = [];
          if (name === 'GowunDodum_400Regular.ttf' || isFontkitChunk(entry)) groups.push('pdf-font', 'pdf-searchable');
          if (isPdfLibChunk(entry) || isPakoChunk(entry)) groups.push('pdf', 'pdf-searchable');
          if (name === 'pdf.worker.min.mjs' || isPdfImportChunk(entry)) groups.push('pdf-import');
          return [...new Set(groups)];
        };
        const optionalFiles = allFiles.filter((file) => optionalGroupsFor(file).length > 0);
        const files = allFiles.filter((file) => !optionalFiles.includes(file));
        const optionalGroups = { 'ocr-kor': [], 'ocr-eng': [], pdf: [], 'pdf-font': [], 'pdf-searchable': [], 'pdf-import': [] };
        for (const file of optionalFiles) for (const group of optionalGroupsFor(file)) optionalGroups[group].push(file);
        for (const group of Object.keys(optionalGroups)) {
          if (!optionalGroups[group].length) throw new Error(`Optional resource group "${group}" is empty`);
        }
        const hashes = {};
        const decodedHashes = {};
        for (const file of allFiles) {
          const entry = bundle[file];
          const data = entry
            ? (entry.type === 'asset' ? entry.source : entry.code)
            : (generatedAssets[file] ?? readFileSync(new URL(`./public/${file}`, import.meta.url)));
          hashes[file] = createHash('sha256').update(data).digest('hex');
          if (file.endsWith('.gz')) {
            try {
              decodedHashes[file] = createHash('sha256').update(gunzipSync(data)).digest('hex');
            } catch {}
          }
        }
        const cachePolicy = `const FILES = ${JSON.stringify(files)};\nconst OPTIONAL_FILES = ${JSON.stringify(optionalFiles)};\nconst OPTIONAL_GROUPS = ${JSON.stringify(optionalGroups)};\n`;
        const revision = createHash('sha256');
        const worker = readFileSync(new URL('./src/sw.js', import.meta.url), 'utf8');
        revision.update(worker).update(fontNotice).update(thirdPartyNotices).update(names.join('\0'));
        for (const file of allFiles) if (hashes[file]) revision.update(hashes[file]);
        revision.update(cachePolicy);
        const releaseId = revision.digest('hex').slice(0, 16);
        const html = bundle['index.html'];
        html.source = html.source.replace('<head>', `<head>\n    <meta name="skunk-release" content="${releaseId}">`);
        hashes['index.html'] = createHash('sha256').update(html.source).digest('hex');
        this.emitFile({
          type: 'asset',
          fileName: 'sw.js',
          source: `const REVISION = ${JSON.stringify(releaseId)};\n${cachePolicy}const DECODED_HASHES = ${JSON.stringify(decodedHashes)};\nconst HASHES = ${JSON.stringify(hashes)};\n${worker}`,
        });
      },
    },
  }],
});
