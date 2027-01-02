// Iowa State RIDGE's reflectivity color curve, from
// scripts/ridge/ReflectivityColorCurveManager.xml. Each entry is [RGB, below20].
// The upstream PNGs contain these colors rather than dBZ values, so map pixels
// back to the nearest curve entry after any resampling.
const COLOR_CURVE = [
  [0x846e90, 1], [0x85718f, 1], [0x86738d, 1], [0x87758b, 1],
  [0x887789, 1], [0x897987, 1], [0x8a7b85, 1], [0x8b7d84, 1],
  [0x8c7f82, 1], [0x8d8180, 1], [0x8e837e, 1], [0x8f857c, 1],
  [0x90877b, 1], [0x918979, 1], [0x928b77, 1], [0x938d75, 1],
  [0x969153, 1], [0x989457, 1], [0x9b975b, 1], [0x9d9a60, 1],
  [0xa09d64, 1], [0xa3a068, 1], [0xa5a36d, 1], [0xa8a671, 1],
  [0xaaa976, 1], [0xadac7a, 1], [0xb0af7e, 1], [0xb2b283, 1],
  [0xb5b587, 1], [0xb7b88c, 1], [0xbabb90, 1], [0xbdbe94, 1],
  [0xbfc199, 1], [0xc2c49d, 1], [0xc4c7a2, 1], [0xc7caa6, 1],
  [0xcacdaa, 1], [0xccd0af, 1], [0xd2d4b4, 1], [0xcfd2b4, 1],
  [0xcccfb4, 1], [0xc9ccb4, 1], [0xc6c9b4, 1], [0xc3c7b4, 1],
  [0xc0c4b4, 1], [0xbdc1b4, 1], [0xb9beb4, 1], [0xb6bbb4, 1],
  [0xb3b9b4, 1], [0xb0b6b4, 1], [0xadb3b4, 1], [0xaab0b4, 1],
  [0xa7aeb4, 1], [0xa4abb4, 1], [0xa0a8b4, 1], [0x9da5b4, 1],
  [0x9aa2b4, 1], [0x97a0b4, 1], [0x949db4, 1], [0x919ab4, 1],
  [0x949bb5, 1], [0x9098b4, 1], [0x8c95b3, 1], [0x8892b2, 1],
  [0x848fb1, 1], [0x808cb0, 1], [0x7c89af, 1], [0x7886ae, 1],
  [0x7483ac, 1], [0x7080ab, 1], [0x6c7daa, 1], [0x6779a9, 1],
  [0x6376a8, 1], [0x5f73a7, 1], [0x5b70a6, 1], [0x576da4, 1],
  [0x536aa3, 1], [0x4f67a2, 1], [0x4b64a1, 1], [0x4761a0, 1],
  [0x435e9f, 1], [0x415b9e, 1], [0x4361a2, 1], [0x4568a6, 1],
  [0x486faa, 1], [0x4a76ae, 1], [0x4d7db2, 1], [0x4f84b6, 1],
  [0x518bbb, 1], [0x5492bf, 1], [0x5699c3, 1], [0x599fc7, 1],
  [0x5ba6cb, 1], [0x5eadcf, 1], [0x60b4d4, 1], [0x62bbd8, 1],
  [0x65c2dc, 1], [0x67c9e0, 1], [0x6ad0e4, 1], [0x6fd6e8, 1],
  [0x68d6d7, 1], [0x61d6c5, 1], [0x59d6b3, 1], [0x52d6a2, 0],
  [0x4bd690, 0], [0x43d67e, 0], [0x3cd66d, 0], [0x35d65b, 0],
  [0x11d518, 0], [0x11d117, 0], [0x10cd17, 0], [0x10c816, 0],
  [0x10c416, 0], [0x0fc015, 0], [0x0fbc15, 0], [0x0fb714, 0],
  [0x0eb314, 0], [0x0eaf13, 0], [0x0eab13, 0], [0x0da612, 0],
  [0x0da212, 0], [0x0d9e11, 0], [0x0c9911, 0], [0x0c9510, 0],
  [0x0c9110, 0], [0x0b8d0f, 0], [0x0b880f, 0], [0x0b840e, 0],
  [0x0a800e, 0], [0x0a7c0d, 0], [0x0a770d, 0], [0x09730c, 0],
  [0x096f0c, 0], [0x096b0b, 0], [0x08660b, 0], [0x08620a, 0],
  [0x095e09, 0], [0x1d6809, 0], [0x327308, 0], [0x467d08, 0],
  [0x5b8807, 0], [0x6f9207, 0], [0x849d06, 0], [0x98a806, 0],
  [0xadb205, 0], [0xc1bd05, 0], [0xd6c704, 0], [0xead204, 0],
  [0xffe200, 0], [0xffdd00, 0], [0xffd800, 0], [0xffd300, 0],
  [0xffce00, 0], [0xffc900, 0], [0xffc400, 0], [0xffc000, 0],
  [0xffbb00, 0], [0xffb600, 0], [0xffb100, 0], [0xffac00, 0],
  [0xffa700, 0], [0xffa200, 0], [0xff9e00, 0], [0xff9900, 0],
  [0xff9400, 0], [0xff8f00, 0], [0xff8a00, 0], [0xff8500, 0],
  [0xff8000, 0], [0xff0000, 0], [0xf80000, 0], [0xf10000, 0],
  [0xea0000, 0], [0xe30000, 0], [0xdc0000, 0], [0xd50000, 0],
  [0xcd0000, 0], [0xc60000, 0], [0xbf0000, 0], [0xb80000, 0],
  [0xb10000, 0], [0xaa0000, 0], [0xa30000, 0], [0x9b0000, 0],
  [0x940000, 0], [0x8d0000, 0], [0x860000, 0], [0x7f0000, 0],
  [0x780000, 0], [0x710000, 0], [0xffffff, 0], [0xfff5ff, 0],
  [0xffeaff, 0], [0xffdfff, 0], [0xffd4ff, 0], [0xffc9ff, 0],
  [0xffbeff, 0], [0xffb3ff, 0], [0xffa8ff, 0], [0xff9dff, 0],
  [0xff92ff, 0], [0xff75ff, 0], [0xfc6bfd, 0], [0xf960fa, 0],
  [0xf656f7, 0], [0xf34bf4, 0], [0xf040f1, 0], [0xed36ef, 0],
  [0xea2bec, 0], [0xe720e9, 0], [0xe416e6, 0], [0xe10be3, 0],
  [0xb200ff, 0], [0xac00fc, 0], [0xa400f7, 0], [0x9b00f4, 0],
  [0x9300ef, 0], [0x8800ea, 0], [0x8300e8, 0], [0x7900e2, 0],
  [0x7200dd, 0], [0x6900db, 0], [0x6300d6, 0], [0x05ecf0, 0],
  [0x05dde0, 0], [0x05cdd0, 0], [0x04bdc0, 0], [0x04aeb0, 0],
  [0x049ea0, 0], [0x038e90, 0], [0x037e80, 0], [0x036f70, 0],
  [0x025f60, 0], [0x024f50, 0], [0x023f40, 0], [0x013030, 0],
  [0x012020, 0], [0x3a67b5, 0], [0xffffff, 0],
]

const exactColors = new Map()
const nearestColors = new Map()
for (const [color, low] of COLOR_CURVE) {
  if (!exactColors.has(color)) exactColors.set(color, low)
}

export function isLowReflectivityColor(r, g, b) {
  const color = (r << 16) | (g << 8) | b
  if (exactColors.has(color)) return exactColors.get(color) === 1
  if (nearestColors.has(color)) return nearestColors.get(color)

  let bestDistance = Infinity
  let low = false
  for (const [candidate, candidateLow] of COLOR_CURVE) {
    const dr = r - ((candidate >> 16) & 255)
    const dg = g - ((candidate >> 8) & 255)
    const db = b - (candidate & 255)
    const distance = dr * dr + dg * dg + db * db
    if (distance < bestDistance) {
      bestDistance = distance
      low = candidateLow === 1
    }
  }
  if (nearestColors.size >= 4096) nearestColors.clear()
  nearestColors.set(color, low)
  return low
}

// Halve alpha in place for reflectivity below 20 dBZ. Transparent pixels stay
// transparent, and readings at 20 dBZ or above retain their original alpha.
export function halveLowReflectivityAlpha(image) {
  if (image.depth !== 8 || image.channels !== 4) return false
  let changed = false
  for (let i = 0; i < image.data.length; i += 4) {
    const alpha = image.data[i + 3]
    if (alpha === 0) continue
    if (!isLowReflectivityColor(image.data[i], image.data[i + 1], image.data[i + 2])) continue
    const nextAlpha = Math.floor(alpha / 2)
    if (nextAlpha !== alpha) {
      image.data[i + 3] = nextAlpha
      changed = true
    }
  }
  return changed
}
