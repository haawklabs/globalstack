import { createHash } from 'node:crypto';

// Terms and identifiers that must never be published (private names, private
// infrastructure, unrelated products). They are stored as salted hashes so the
// list does not publish them either. Add one with hashDeniedToken('<term>').
const salt = 'globalstack-published-content:';
const deniedHashes = new Set([
  '084c3d3cd52e80ead1db7ce2611a921ccd38075c5da1ac94d988375336f377b5',
  'd2cd1693c84711c1f3e53b6d593d9381aef0fc6f6402a76129de42415da3da19',
  '2c0dafea3b81467481b6d78cc1ebd8e1fac3c3ec6a70c0db4905f29bdf97b80c',
  'a5c4440df9ee99deefa2a1d2fff3add4510736ab18957c656c07a903f596c030',
  '560d0ecb7553805527f928a390b849a8d97f0812aea94e99670da79143305069',
  'feadd66cf35be1840cf876202144478a4105af6d098335d7a7bae060bda2b404',
  '2862e90847b1beff827538732f0714211a8c302543ae6644f69ab57b1f843fa8',
  '9629ce3e08af9d238eb8a1a46617ddb88eb7d94f6e93fa5db24739d11846761f',
  '2f1e9595b30b7d836980ff5d41bd7957dcf9e3601bd0c0392b49a4842389c624',
  '885d12d40b0cc5b3f1d48168669e7f6ea64eb88247690312883b84d6000eb7df',
  'cfe299abaeeaa4df225f466466637c09116c9be308fc369af975418428ca292f',
  '1f7e8c94d6972e95607ee2a24ea083dc57897944dab425d21ec18f2c50d7f082',
  '5f19665d90badbcd08c0d0c5fe187a7a798f91b8431320cc91892c82fbf8e46f',
  'e448c81069e83b5260ec1b1c27ebd09b375d3ea01c3408b067f1738417d84607',
  '2ec995698f6096dd2beedbee569d90268071e0128e4870a885543a440bbe5a6c',
  '71ef416b849b7f1aaf1059ee5dcc2186bc595b971e04cb14b1392e92af38c021',
  '3d79169bc331dd66930d4163caf896caaaf8157e398d9bdabee21c54f28b2b63',
  '99ba0f597d6ed98e39ebeca79072b73cbe0af936e31bde3225d9df3858a2eb42',
  '44f3130904f1e1b853fa4187fa65df7511ac20db3a49a374a33440ccdb5ad139',
  '3d0608c54400cb0a47e1b2025a9d50145af902a70ce11b9cb95367d09d93a2a4',
  '6baf4232b7c0c82426baa10a7e3112cefcd5cc293535e1953b6956611a02a834',
  '4fbc2b8306adf60d520dcde1de221e21a866e875eedbefe9f76646bf1de95c4a',
  '52030f72e7bad7e00cf2dbd8017ca56f1e06cf375bb1295940084b603e30a887',
]);

export function hashDeniedToken(token) {
  return createHash('sha256').update(salt + String(token).toLowerCase()).digest('hex');
}

const tokenPattern = /[a-z0-9]+(?:[.-][a-z0-9]+)*/g;

function* tokens(text) {
  for (const match of text.toLowerCase().matchAll(tokenPattern)) {
    const token = match[0];
    yield [token, match.index];
    if (/[.-]/.test(token)) {
      let offset = 0;
      for (const part of token.split(/[.-]/)) { yield [part, match.index + offset]; offset += part.length + 1; }
    }
  }
}

export function findDeniedContent(text, { hashes = deniedHashes } = {}) {
  const findings = [];
  const value = String(text);
  for (const [token, index] of tokens(value)) {
    if (hashes.has(hashDeniedToken(token))) findings.push({ kind: 'denied term', index });
  }
  for (const match of value.matchAll(/\u2014/g)) findings.push({ kind: 'em dash', index: match.index });
  return findings;
}
