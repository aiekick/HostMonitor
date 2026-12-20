// Zero-dependency extension icon generator: node scripts/genIcon.js
// Renders medias/icon.png (128x128): a dark rounded card with a CPU
// curve over three meters.
// Node stdlib only (fs, path, zlib), same philosophy as package.js.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 128;
const pixels = Buffer.alloc(SIZE * SIZE * 4); // RGBA, transparent by default

function setPixel(aX, aY, aColor) {
    if (aX < 0 || aY < 0 || aX >= SIZE || aY >= SIZE) {
        return;
    }
    const offset = (aY * SIZE + aX) * 4;
    pixels[offset] = aColor[0];
    pixels[offset + 1] = aColor[1];
    pixels[offset + 2] = aColor[2];
    pixels[offset + 3] = aColor[3];
}

function fillRoundedRect(aLeft, aTop, aWidth, aHeight, aRadius, aColor) {
    for (let y = aTop; y < aTop + aHeight; y++) {
        for (let x = aLeft; x < aLeft + aWidth; x++) {
            const cornerX = Math.max(aLeft + aRadius - x, x - (aLeft + aWidth - 1 - aRadius), 0);
            const cornerY = Math.max(aTop + aRadius - y, y - (aTop + aHeight - 1 - aRadius), 0);
            if (cornerX * cornerX + cornerY * cornerY <= aRadius * aRadius) {
                setPixel(x, y, aColor);
            }
        }
    }
}

function drawSegment(aStartX, aStartY, aEndX, aEndY, aThickness, aColor) {
    const minX = Math.floor(Math.min(aStartX, aEndX) - aThickness);
    const maxX = Math.ceil(Math.max(aStartX, aEndX) + aThickness);
    const minY = Math.floor(Math.min(aStartY, aEndY) - aThickness);
    const maxY = Math.ceil(Math.max(aStartY, aEndY) + aThickness);
    const segmentX = aEndX - aStartX;
    const segmentY = aEndY - aStartY;
    const lengthSquared = segmentX * segmentX + segmentY * segmentY;
    const halfThickness = aThickness * 0.5;
    for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
            let projection = 0;
            if (lengthSquared > 0) {
                projection = ((x - aStartX) * segmentX + (y - aStartY) * segmentY) / lengthSquared;
                projection = Math.max(0, Math.min(1, projection));
            }
            const closestX = aStartX + projection * segmentX;
            const closestY = aStartY + projection * segmentY;
            const deltaX = x - closestX;
            const deltaY = y - closestY;
            if (deltaX * deltaX + deltaY * deltaY <= halfThickness * halfThickness) {
                setPixel(x, y, aColor);
            }
        }
    }
}

// ---- compose the icon ----
const BACKGROUND = [30, 30, 40, 255];
const GRID = [52, 54, 70, 255];
const PULSE = [75, 160, 255, 255];
const PULSE_FILL = [40, 66, 104, 255];
const BARS = [[70, 200, 120, 255], [75, 160, 255, 255], [225, 150, 50, 255]];

fillRoundedRect(4, 4, SIZE - 8, SIZE - 8, 26, BACKGROUND);
// The chart: grid, filled curve.
for (const gridY of [30, 50, 70]) {
    drawSegment(20, gridY, 108, gridY, 2, GRID);
}
const CURVE = [[18, 66], [36, 66], [48, 26], [64, 76], [76, 44], [84, 60], [110, 60]];
for (let segment = 0; segment < CURVE.length - 1; segment++) {
    const [startX, startY] = CURVE[segment];
    const [endX, endY] = CURVE[segment + 1];
    for (let x = startX; x <= endX; x++) {
        const curveY = Math.round(startY + (endY - startY) * (x - startX) / (endX - startX));
        for (let y = curveY; y < 82; y++) {
            setPixel(x, y, PULSE_FILL);
        }
    }
}
for (let segment = 0; segment < CURVE.length - 1; segment++) {
    drawSegment(...CURVE[segment], ...CURVE[segment + 1], 7, PULSE);
}
// The processes: three meters.
[88, 64, 40].forEach((aWidth, aIndex) => {
    fillRoundedRect(20, 88 + aIndex * 9, aWidth, 6, 3, BARS[aIndex]);
});

// ---- minimal PNG writer (signature + IHDR + IDAT + IEND) ----
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let tableIndex = 0; tableIndex < 256; tableIndex++) {
        let crcValue = tableIndex;
        for (let bitIndex = 0; bitIndex < 8; bitIndex++) {
            crcValue = crcValue & 1 ? 0xedb88320 ^ (crcValue >>> 1) : crcValue >>> 1;
        }
        table[tableIndex] = crcValue >>> 0;
    }
    return table;
})();

function crc32(aBuffer) {
    let crcValue = 0xffffffff;
    for (let byteIndex = 0; byteIndex < aBuffer.length; byteIndex++) {
        crcValue = CRC_TABLE[(crcValue ^ aBuffer[byteIndex]) & 0xff] ^ (crcValue >>> 8);
    }
    return (crcValue ^ 0xffffffff) >>> 0;
}

function makeChunk(aType, aData) {
    const chunk = Buffer.alloc(12 + aData.length);
    chunk.writeUInt32BE(aData.length, 0);
    chunk.write(aType, 4, 'ascii');
    aData.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + aData.length)), 8 + aData.length);
    return chunk;
}

const ihdrData = Buffer.alloc(13);
ihdrData.writeUInt32BE(SIZE, 0);
ihdrData.writeUInt32BE(SIZE, 4);
ihdrData[8] = 8; // bit depth
ihdrData[9] = 6; // color type RGBA
const scanlines = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
    // filter byte 0 (None) then the row
    pixels.copy(scanlines, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}
const pngBuffer = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk('IHDR', ihdrData),
    makeChunk('IDAT', zlib.deflateSync(scanlines, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0))
]);

const outputPath = path.join(path.resolve(__dirname, '..'), 'medias', 'icon.png');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, pngBuffer);
console.log(`[hmon] icon written: ${outputPath} (${pngBuffer.length} bytes)`);
