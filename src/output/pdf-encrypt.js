const encoder = new TextEncoder();
const ZERO_IV = new Uint8Array(16);
const EMPTY_BYTES = new Uint8Array(0);
const PERMISSIONS_ALL_USER = -4;
const MAX_PASSWORD_BYTES = 127;

function concatBytes(...chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

async function digestBytes(algorithm, data) {
  const buffer = await crypto.subtle.digest(algorithm, data);
  return new Uint8Array(buffer);
}

async function aesCbcEncryptNoPad(keyBytes, iv, plaintext) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt']);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, plaintext);
  return new Uint8Array(encrypted, 0, plaintext.byteLength);
}

function mod3First16Bytes(bytes) {
  let sum = 0;
  for (let i = 0; i < 16; i += 1) sum += bytes[i];
  return sum % 3;
}

async function computeHardenedHash(passwordBytes, salt, userKey48 = EMPTY_BYTES, checkAbort = null) {
  checkAbort?.();
  const initialInput = concatBytes(passwordBytes, salt, userKey48);
  let k = await digestBytes('SHA-256', initialInput);
  initialInput.fill(0);
  let round = 0;
  try {
    while (true) {
      checkAbort?.();
      const unit = concatBytes(passwordBytes, k, userKey48);
      const k1 = new Uint8Array(unit.byteLength * 64);
      for (let i = 0; i < 64; i += 1) k1.set(unit, i * unit.byteLength);
      unit.fill(0);
      const encrypted = await aesCbcEncryptNoPad(k.subarray(0, 16), k.subarray(16, 32), k1);
      k1.fill(0);
      const rem = mod3First16Bytes(encrypted);
      const lastByte = encrypted[encrypted.byteLength - 1];
      const algorithm = rem === 0 ? 'SHA-256' : rem === 1 ? 'SHA-384' : 'SHA-512';
      const nextK = await digestBytes(algorithm, encrypted);
      encrypted.fill(0);
      k.fill(0);
      k = nextK;
      const roundNumber = round + 1;
      if (roundNumber >= 64 && lastByte <= roundNumber - 32) {
        return k.slice(0, 32);
      }
      round += 1;
    }
  } finally {
    k.fill(0);
  }
}

export function encodePasswordBytes(password) {
  const utf8 = encoder.encode(String(password));
  if (utf8.byteLength <= MAX_PASSWORD_BYTES) return utf8;
  let end = MAX_PASSWORD_BYTES;
  while (end > 0 && (utf8[end] & 0xc0) === 0x80) end -= 1;
  return utf8.subarray(0, end);
}

function buildPermsPlaintext(permissions, encryptMetadata) {
  const perms = new Uint8Array(16);
  const view = new DataView(perms.buffer);
  view.setInt32(0, permissions, true);
  perms[4] = 0xff;
  perms[5] = 0xff;
  perms[6] = 0xff;
  perms[7] = 0xff;
  perms[8] = encryptMetadata ? 0x54 : 0x46;
  perms[9] = 0x61;
  perms[10] = 0x64;
  perms[11] = 0x62;
  perms.set(randomBytes(4), 12);
  return perms;
}

export async function createPdfEncryptor(password, options = {}) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('PDF 비밀번호를 입력해 주세요.');
  }

  const { signal, onAbortCheck } = options;
  const checkAbort = onAbortCheck ?? (() => {
    if (signal?.aborted) throw new DOMException('파일 만들기를 중단했어요.', 'AbortError');
  });
  checkAbort();

  const userPasswordBytes = encodePasswordBytes(password);
  const ownerPasswordBytes = randomBytes(32);
  const fileKey = randomBytes(32);
  const fileId = randomBytes(16);
  const userSalt = randomBytes(16);
  const ownerSalt = randomBytes(16);

  let userHash = null;
  let userEncryptionKey = null;
  let ownerHash = null;
  let ownerEncryptionKey = null;
  let permsPlaintext = null;
  let uEntry;
  let ueEntry;
  let oEntry;
  let oeEntry;
  let permsEntry;
  let aesKey = null;

  try {
    const userValidationSalt = userSalt.subarray(0, 8);
    const userKeySalt = userSalt.subarray(8, 16);
    userHash = await computeHardenedHash(userPasswordBytes, userValidationSalt, EMPTY_BYTES, checkAbort);
    uEntry = concatBytes(userHash, userValidationSalt, userKeySalt);
    userEncryptionKey = await computeHardenedHash(userPasswordBytes, userKeySalt, EMPTY_BYTES, checkAbort);
    ueEntry = await aesCbcEncryptNoPad(userEncryptionKey, ZERO_IV, fileKey);

    const ownerValidationSalt = ownerSalt.subarray(0, 8);
    const ownerKeySalt = ownerSalt.subarray(8, 16);
    ownerHash = await computeHardenedHash(ownerPasswordBytes, ownerValidationSalt, uEntry, checkAbort);
    oEntry = concatBytes(ownerHash, ownerValidationSalt, ownerKeySalt);
    ownerEncryptionKey = await computeHardenedHash(ownerPasswordBytes, ownerKeySalt, uEntry, checkAbort);
    oeEntry = await aesCbcEncryptNoPad(ownerEncryptionKey, ZERO_IV, fileKey);

    permsPlaintext = buildPermsPlaintext(PERMISSIONS_ALL_USER, true);
    permsEntry = await aesCbcEncryptNoPad(fileKey, ZERO_IV, permsPlaintext);

    checkAbort();
    aesKey = await crypto.subtle.importKey('raw', fileKey, { name: 'AES-CBC' }, false, ['encrypt']);
  } finally {
    userPasswordBytes.fill(0);
    ownerPasswordBytes.fill(0);
    userSalt.fill(0);
    ownerSalt.fill(0);
    userHash?.fill(0);
    userEncryptionKey?.fill(0);
    ownerHash?.fill(0);
    ownerEncryptionKey?.fill(0);
    permsPlaintext?.fill(0);
    fileKey.fill(0);
  }

  async function encryptBytes(plaintext) {
    if (!aesKey) throw new Error('암호화 키가 이미 해제되었어요.');
    const iv = randomBytes(16);
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, aesKey, plaintext);
    const ciphertext = new Uint8Array(encrypted);
    const result = new Uint8Array(16 + ciphertext.byteLength);
    result.set(iv, 0);
    result.set(ciphertext, 16);
    return result;
  }

  async function encryptObject(object, pdfLib, context) {
    const { PDFArray, PDFDict, PDFHexString, PDFString } = pdfLib;
    if (object instanceof PDFHexString || object instanceof PDFString) {
      const encrypted = await encryptBytes(object.asBytes());
      return PDFHexString.of(bytesToHex(encrypted));
    }
    if (object instanceof PDFArray) {
      const out = PDFArray.withContext(context);
      for (let i = 0; i < object.size(); i += 1) {
        out.push(await encryptObject(object.get(i), pdfLib, context));
      }
      return out;
    }
    if (object instanceof PDFDict) {
      const out = PDFDict.withContext(context);
      for (const [key, value] of object.entries()) {
        out.set(key, await encryptObject(value, pdfLib, context));
      }
      return out;
    }
    return object;
  }

  function createEncryptDict(context, pdfLib) {
    const { PDFBool, PDFDict, PDFHexString, PDFName, PDFNumber } = pdfLib;
    const stdCf = PDFDict.withContext(context);
    stdCf.set(PDFName.of('AuthEvent'), PDFName.of('DocOpen'));
    stdCf.set(PDFName.of('CFM'), PDFName.of('AESV3'));
    stdCf.set(PDFName.of('Length'), PDFNumber.of(32));

    const cf = PDFDict.withContext(context);
    cf.set(PDFName.of('StdCF'), stdCf);

    const encryptDict = PDFDict.withContext(context);
    encryptDict.set(PDFName.of('Filter'), PDFName.of('Standard'));
    encryptDict.set(PDFName.of('V'), PDFNumber.of(5));
    encryptDict.set(PDFName.of('R'), PDFNumber.of(6));
    encryptDict.set(PDFName.of('Length'), PDFNumber.of(256));
    encryptDict.set(PDFName.of('P'), PDFNumber.of(PERMISSIONS_ALL_USER));
    encryptDict.set(PDFName.of('O'), PDFHexString.of(bytesToHex(oEntry)));
    encryptDict.set(PDFName.of('U'), PDFHexString.of(bytesToHex(uEntry)));
    encryptDict.set(PDFName.of('OE'), PDFHexString.of(bytesToHex(oeEntry)));
    encryptDict.set(PDFName.of('UE'), PDFHexString.of(bytesToHex(ueEntry)));
    encryptDict.set(PDFName.of('Perms'), PDFHexString.of(bytesToHex(permsEntry)));
    encryptDict.set(PDFName.of('EncryptMetadata'), PDFBool.True);
    encryptDict.set(PDFName.of('StmF'), PDFName.of('StdCF'));
    encryptDict.set(PDFName.of('StrF'), PDFName.of('StdCF'));
    encryptDict.set(PDFName.of('CF'), cf);
    return encryptDict;
  }

  function createFileIdArray(context, pdfLib) {
    const { PDFArray, PDFHexString } = pdfLib;
    const hexId = bytesToHex(fileId);
    const idArray = PDFArray.withContext(context);
    idArray.push(PDFHexString.of(hexId));
    idArray.push(PDFHexString.of(hexId));
    return idArray;
  }

  function destroy() {
    aesKey = null;
    fileKey.fill(0);
    fileId.fill(0);
    uEntry.fill(0);
    ueEntry.fill(0);
    oEntry.fill(0);
    oeEntry.fill(0);
    permsEntry.fill(0);
  }

  return {
    encryptBytes,
    encryptObject,
    createEncryptDict,
    createFileIdArray,
    destroy,
  };
}
