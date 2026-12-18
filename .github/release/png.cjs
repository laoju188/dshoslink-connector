'use strict'
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { join } = require('node:path')
const sharp = createRequire(join(process.argv[2], 'package.json'))('sharp')
async function verifyImage() {
  const data = await sharp({
    create: { width: 2, height: 2, channels: 3, background: { r: 17, g: 29, b: 61 } },
  }).png().toBuffer()
  const meta = await sharp(data).metadata()
  assert.equal(meta.format, 'png')
  assert.equal(meta.width, 2)
  assert.equal(meta.height, 2)
}
verifyImage().catch(() => {
  console.error('PNG round trip failed')
  process.exitCode = 1
})
