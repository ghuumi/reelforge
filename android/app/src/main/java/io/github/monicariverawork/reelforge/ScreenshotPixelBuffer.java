package io.github.monicariverawork.reelforge;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

final class ScreenshotPixelBuffer {
    private ScreenshotPixelBuffer() {
    }

    static ByteBuffer copyRows(
        ByteBuffer source,
        int width,
        int height,
        int rowStride,
        int pixelStride
    ) {
        if (width <= 0 || height <= 0 || rowStride <= 0) {
            throw new IllegalArgumentException("Screenshot dimensions and row stride must be positive.");
        }
        if (pixelStride < 4) {
            throw new IllegalArgumentException("Pixel stride must be at least 4 bytes for RGBA pixels.");
        }
        if (rowStride < width * pixelStride) {
            throw new IllegalArgumentException("Row stride is smaller than a screenshot row.");
        }

        ByteBuffer result = ByteBuffer.allocate(width * height * 4).order(ByteOrder.nativeOrder());
        ByteBuffer input = source.duplicate().order(ByteOrder.nativeOrder());
        int sourceStart = source.position();
        int sourceLimit = source.limit();

        if (pixelStride == 4) {
            byte[] row = new byte[width * 4];
            for (int y = 0; y < height; y++) {
                int rowOffset = sourceStart + y * rowStride;
                int rowBytes = width * 4;
                if (rowOffset < sourceStart || rowOffset + rowBytes > sourceLimit) {
                    throw new IllegalArgumentException("Screenshot buffer ends before the final pixel row.");
                }
                input.position(rowOffset);
                input.get(row, 0, rowBytes);
                result.put(row);
            }
            result.rewind();
            return result;
        }

        for (int y = 0; y < height; y++) {
            int rowOffset = y * rowStride;
            for (int x = 0; x < width; x++) {
                int pixelOffset = sourceStart + rowOffset + x * pixelStride;
                if (pixelOffset < sourceStart || pixelOffset + 4 > sourceLimit) {
                    throw new IllegalArgumentException("Screenshot buffer ends before the final pixel row.");
                }
                for (int byteIndex = 0; byteIndex < 4; byteIndex++) {
                    result.put(input.get(pixelOffset + byteIndex));
                }
            }
        }
        result.rewind();
        return result;
    }
}
