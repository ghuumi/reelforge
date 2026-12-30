package io.github.monicariverawork.reelforge;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertThrows;

import java.nio.ByteBuffer;
import org.junit.Test;

public class ScreenshotPixelBufferTest {
    @Test
    public void copyRowsTightlyCopiesStridedPixelsWithoutFinalRowPadding() {
        int width = 3;
        int height = 2;
        int rowStride = 16;
        int pixelStride = 4;
        ByteBuffer source = ByteBuffer.allocate((height - 1) * rowStride + width * pixelStride);

        byte[] rowOne = new byte[] {
            1, 2, 3, 4,
            5, 6, 7, 8,
            9, 10, 11, 12,
            13, 14, 15, 16
        };
        byte[] rowTwo = new byte[] {
            17, 18, 19, 20,
            21, 22, 23, 24,
            25, 26, 27, 28
        };
        source.put(rowOne);
        source.put(rowTwo);
        source.rewind();

        ByteBuffer result = ScreenshotPixelBuffer.copyRows(
            source,
            width,
            height,
            rowStride,
            pixelStride
        );
        byte[] actual = new byte[width * height * 4];
        result.get(actual);

        byte[] expected = new byte[] {
            1, 2, 3, 4,
            5, 6, 7, 8,
            9, 10, 11, 12,
            17, 18, 19, 20,
            21, 22, 23, 24,
            25, 26, 27, 28
        };
        assertArrayEquals(expected, actual);
    }

    @Test
    public void copyRowsSupportsPixelStrideGreaterThanFourWithFinalRowAtLimit() {
        int width = 2;
        int height = 2;
        int rowStride = 20;
        int pixelStride = 8;
        ByteBuffer source = ByteBuffer.allocate(32);
        byte[] pixels = new byte[] {
            1, 2, 3, 4, 90, 91, 90, 91,
            5, 6, 7, 8, 92, 93, 92, 93,
            90, 90, 90, 90,
            9, 10, 11, 12, 94, 95, 94, 95,
            13, 14, 15, 16
        };
        source.put(pixels);
        source.rewind();

        ByteBuffer result = ScreenshotPixelBuffer.copyRows(
            source,
            width,
            height,
            rowStride,
            pixelStride
        );
        byte[] actual = new byte[width * height * 4];
        result.get(actual);

        assertArrayEquals(new byte[] {
            1, 2, 3, 4,
            5, 6, 7, 8,
            9, 10, 11, 12,
            13, 14, 15, 16
        }, actual);
    }

    @Test
    public void copyRowsStartsAtSourcePosition() {
        ByteBuffer source = ByteBuffer.allocate(12);
        source.put(new byte[] { 99, 99, 99, 99 });
        source.put(new byte[] { 21, 22, 23, 24 });
        source.position(4);
        source.limit(8);

        ByteBuffer result = ScreenshotPixelBuffer.copyRows(
            source,
            1,
            1,
            8,
            8
        );
        byte[] actual = new byte[4];
        result.get(actual);

        assertArrayEquals(new byte[] { 21, 22, 23, 24 }, actual);
    }

    @Test
    public void copyRowsRejectsMissingFinalPixel() {
        ByteBuffer source = ByteBuffer.allocate(11);

        assertThrows(IllegalArgumentException.class, () -> ScreenshotPixelBuffer.copyRows(
            source,
            2,
            1,
            16,
            8
        ));
    }

    @Test
    public void copyRowsRejectsPixelStrideBelowRgbaStride() {
        ByteBuffer source = ByteBuffer.allocate(4);

        assertThrows(IllegalArgumentException.class, () -> ScreenshotPixelBuffer.copyRows(
            source,
            1,
            1,
            4,
            3
        ));
    }
}
