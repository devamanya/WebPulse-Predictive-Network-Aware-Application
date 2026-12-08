"""Generate 3-tier PNG images and 2-bitrate H.264 MP4 videos for PulseLearn media."""

import math
import os
import struct
import zlib

MEDIA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "media")

THEMES = [
    ("img-lesson-1", "vid-lesson-1", (20, 45, 95), (56, 189, 248), (16, 185, 129)),
    ("img-lesson-2", "vid-lesson-2", (35, 25, 85), (168, 85, 247), (244, 114, 182)),
    ("img-lesson-3", "vid-lesson-3", (18, 58, 56), (45, 212, 191), (250, 204, 21)),
    ("img-lesson-4", "vid-lesson-4", (68, 28, 34), (251, 146, 60), (248, 113, 113)),
    ("img-lesson-5", "vid-lesson-5", (24, 38, 64), (96, 165, 250), (192, 132, 252)),
]


def png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def make_png(width: int, height: int, c1: tuple, c2: tuple, c3: tuple, seed_idx: int, compress_level: int = 6) -> bytes:
    """Create a rich gradient + waveform + grid PNG so high/med/low tiers have realistic byte sizes."""
    rows = bytearray()
    for y in range(height):
        rows.append(0)  # filter type 0
        fy = y / max(1, height - 1)
        wave_center = 0.52 + 0.16 * math.sin(fy * math.pi * 3 + seed_idx)
        for x in range(width):
            fx = x / max(1, width - 1)
            # Base gradient
            r = c1[0] * (1 - fx) + c2[0] * fx * 0.7 + c3[0] * fy * 0.3
            g = c1[1] * (1 - fx) + c2[1] * fx * 0.7 + c3[1] * fy * 0.3
            b = c1[2] * (1 - fx) + c2[2] * fx * 0.7 + c3[2] * fy * 0.3

            # Subtle grid
            if (x % max(8, width // 16) == 0) or (y % max(8, height // 9) == 0):
                r = min(255, r + 18)
                g = min(255, g + 20)
                b = min(255, b + 24)

            # Signal waveform ribbon
            wave_y = 0.5 + 0.22 * math.sin(fx * math.pi * (3 + seed_idx * 0.7)) * math.cos(fx * 5.0 + seed_idx)
            dist = abs(fy - wave_y)
            if dist < 0.035:
                glow = 1.0 - dist / 0.035
                r = r * (1 - glow) + c3[0] * glow
                g = g * (1 - glow) + c3[1] * glow
                b = b * (1 - glow) + c3[2] * glow

            # Deterministic micro-texture on high/med so PNG size scales meaningfully
            if width >= 400:
                dither = ((x * 37 + y * 17 + seed_idx * 13) % 11) - 5
                if abs(fx - wave_center) < 0.25:
                    dither *= 2
                r = max(0, min(255, int(r + dither)))
                g = max(0, min(255, int(g + dither)))
                b = max(0, min(255, int(b + dither)))
            else:
                r = max(0, min(255, int(r)))
                g = max(0, min(255, int(g)))
                b = max(0, min(255, int(b)))

            rows.extend((r, g, b))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(rows), level=compress_level)
    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", idat)
        + png_chunk(b"IEND", b"")
    )


class BitWriter:
    def __init__(self) -> None:
        self.buf = bytearray()
        self.cur = 0
        self.bits = 0

    def write_bit(self, bit: int) -> None:
        self.cur = (self.cur << 1) | (bit & 1)
        self.bits += 1
        if self.bits == 8:
            self.buf.append(self.cur)
            self.cur = 0
            self.bits = 0

    def write_bits(self, val: int, count: int) -> None:
        for i in range(count - 1, -1, -1):
            self.write_bit((val >> i) & 1)

    def write_ue(self, val: int) -> None:
        code_num = val + 1
        bit_len = code_num.bit_length()
        for _ in range(bit_len - 1):
            self.write_bit(0)
        self.write_bits(code_num, bit_len)

    def write_se(self, val: int) -> None:
        mapped = 0 if val == 0 else (2 * val - 1 if val > 0 else -2 * val)
        self.write_ue(mapped)

    def align_zero(self) -> None:
        while self.bits != 0:
            self.write_bit(0)

    def rbsp_trailing(self) -> None:
        self.write_bit(1)
        self.align_zero()

    def write_bytes(self, data: bytes) -> None:
        self.align_zero()
        self.buf.extend(data)


def escape_rbsp(rbsp: bytes) -> bytes:
    """Insert 0x03 emulation prevention bytes if 0x000000..0x000003 occurs."""
    out = bytearray()
    zeros = 0
    for byte in rbsp:
        if zeros >= 2 and byte <= 3:
            out.append(3)
            zeros = 0
        out.append(byte)
        zeros = zeros + 1 if byte == 0 else 0
    return bytes(out)


def make_sps_nal(w_mb: int, h_mb: int) -> bytes:
    bw = BitWriter()
    bw.write_bits(66, 8)   # profile_idc = Baseline
    bw.write_bits(0xE0, 8) # constraint flags
    bw.write_bits(30, 8)   # level_idc = 3.0
    bw.write_ue(0)         # sps_id
    bw.write_ue(0)         # log2_max_frame_num_minus4
    bw.write_ue(0)         # pic_order_cnt_type
    bw.write_ue(0)         # log2_max_pic_order_cnt_lsb_minus4
    bw.write_ue(0)         # max_num_ref_frames
    bw.write_bit(0)        # gaps_in_frame_num_value_allowed_flag
    bw.write_ue(w_mb - 1)
    bw.write_ue(h_mb - 1)
    bw.write_bit(1)        # frame_mbs_only_flag
    bw.write_bit(1)        # direct_8x8_inference_flag
    bw.write_bit(0)        # frame_cropping_flag
    bw.write_bit(0)        # vui_parameters_present_flag
    bw.rbsp_trailing()
    return b"\x67" + escape_rbsp(bytes(bw.buf))


def make_pps_nal() -> bytes:
    bw = BitWriter()
    bw.write_ue(0)  # pps_id
    bw.write_ue(0)  # sps_id
    bw.write_bit(0) # entropy_coding_mode_flag (CAVLC)
    bw.write_bit(0) # bottom_field_pic_order_in_frame_present_flag
    bw.write_ue(0)  # num_slice_groups_minus1
    bw.write_ue(0)  # num_ref_idx_l0_default_active_minus1
    bw.write_ue(0)  # num_ref_idx_l1_default_active_minus1
    bw.write_bit(0) # weighted_pred_flag
    bw.write_bits(0, 2) # weighted_bipred_idc
    bw.write_se(0)  # pic_init_qp_minus26
    bw.write_se(0)  # pic_init_qs_minus26
    bw.write_se(0)  # chroma_qp_index_offset
    bw.write_bit(0) # deblocking_filter_control_present_flag
    bw.write_bit(0) # constrained_intra_pred_flag
    bw.write_bit(0) # redundant_pic_cnt_present_flag
    bw.rbsp_trailing()
    return b"\x68" + escape_rbsp(bytes(bw.buf))


def rgb_to_yuv_clamped(r: float, g: float, b: float) -> tuple[int, int, int]:
    y = int(16 + (65.738 * r + 129.057 * g + 25.064 * b) / 256.0)
    cb = int(128 + (-37.945 * r - 74.494 * g + 112.439 * b) / 256.0)
    cr = int(128 + (112.439 * r - 94.154 * g - 18.285 * b) / 256.0)
    return (
        max(16, min(235, y)),
        max(16, min(240, cb)),
        max(16, min(240, cr)),
    )


def make_idr_nal(w_mb: int, h_mb: int, frame_idx: int, c1: tuple, c2: tuple, c3: tuple, seed_idx: int) -> bytes:
    bw = BitWriter()
    bw.write_ue(0)                # first_mb_in_slice
    bw.write_ue(7)                # slice_type = I (all I)
    bw.write_ue(0)                # pps_id
    bw.write_bits(0, 4)           # frame_num
    bw.write_ue(frame_idx % 2)    # idr_pic_id
    bw.write_bits(0, 4)           # pic_order_cnt_lsb
    bw.write_bit(0)               # no_output_of_prior_pics_flag
    bw.write_bit(0)               # long_term_reference_flag
    bw.write_se(0)                # slice_qp_delta

    phase = frame_idx * 0.45 + seed_idx
    for mby in range(h_mb):
        fy = (mby + 0.5) / h_mb
        for mbx in range(w_mb):
            fx = (mbx + 0.5) / w_mb
            bw.write_ue(25)  # I_PCM
            bw.align_zero()
            wave = 0.5 + 0.3 * math.sin(fx * 6.28 + phase)
            highlight = max(0.0, 1.0 - abs(fy - wave) * 4.5)
            r = c1[0] * (1 - fx) + c2[0] * fx
            g = c1[1] * (1 - fx) + c2[1] * fx
            b = c1[2] * (1 - fx) + c2[2] * fx
            r = r * (1 - highlight) + c3[0] * highlight
            g = g * (1 - highlight) + c3[1] * highlight
            b = b * (1 - highlight) + c3[2] * highlight
            y_val, cb_val, cr_val = rgb_to_yuv_clamped(r, g, b)
            # 256 Y + 64 Cb + 64 Cr (clamped >=16 so no 0x00000x sequences appear)
            bw.buf.extend(bytes([y_val]) * 256)
            bw.buf.extend(bytes([cb_val]) * 64)
            bw.buf.extend(bytes([cr_val]) * 64)

    bw.rbsp_trailing()
    # Since Y/Cb/Cr bytes are in [16..240], only header could ever need escaping; run escape_rbsp on slice header?
    # Better: run escape_rbsp on full rbsp (fast for ~10-40KB frames).
    return b"\x65" + escape_rbsp(bytes(bw.buf))


def mp4_box(box_type: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", 8 + len(payload)) + box_type + payload


def mp4_fullbox(box_type: bytes, version: int, flags: int, payload: bytes) -> bytes:
    return mp4_box(box_type, struct.pack(">I", (version << 24) | (flags & 0xFFFFFF)) + payload)


def make_mp4(w_mb: int, h_mb: int, num_frames: int, fps: int, c1: tuple, c2: tuple, c3: tuple, seed_idx: int) -> bytes:
    width = w_mb * 16
    height = h_mb * 16
    sps = make_sps_nal(w_mb, h_mb)
    pps = make_pps_nal()

    samples = []
    for i in range(num_frames):
        nal = make_idr_nal(w_mb, h_mb, i, c1, c2, c3, seed_idx)
        samples.append(struct.pack(">I", len(nal)) + nal)

    mdat_payload = b"".join(samples)
    timescale = 1000
    sample_dur = timescale // fps
    total_dur = sample_dur * num_frames

    ftyp = mp4_box(b"ftyp", b"isom\x00\x00\x02\x00isomiso2avc1mp41")

    # Build avcC
    avcc_payload = (
        bytes([1, sps[1], sps[2], sps[3], 0xFF, 0xE1])
        + struct.pack(">H", len(sps)) + sps
        + bytes([1])
        + struct.pack(">H", len(pps)) + pps
    )
    avcc = mp4_box(b"avcC", avcc_payload)

    # avc1 visual sample entry (78 bytes header + avcC)
    avc1_header = (
        b"\x00" * 6
        + struct.pack(">H", 1)  # data_reference_index
        + b"\x00" * 16
        + struct.pack(">HH", width, height)
        + struct.pack(">II", 0x00480000, 0x00480000)  # 72 dpi
        + b"\x00" * 4
        + struct.pack(">H", 1)  # frame_count
        + b"\x00" * 32          # compressorname
        + struct.pack(">HH", 0x0018, 0xFFFF)
    )
    avc1 = mp4_box(b"avc1", avc1_header + avcC_box_wrap(avcc))
    stsd = mp4_fullbox(b"stsd", 0, 0, struct.pack(">I", 1) + avc1)
    stts = mp4_fullbox(b"stts", 0, 0, struct.pack(">III", 1, num_frames, sample_dur))
    stsc = mp4_fullbox(b"stsc", 0, 0, struct.pack(">IIII", 1, 1, num_frames, 1))
    stsz = mp4_fullbox(
        b"stsz",
        0,
        0,
        struct.pack(">II", 0, num_frames) + b"".join(struct.pack(">I", len(s)) for s in samples),
    )

    # Compute stco offset after building moov with placeholder offset 0
    def build_moov(chunk_offset: int) -> bytes:
        stco = mp4_fullbox(b"stco", 0, 0, struct.pack(">II", 1, chunk_offset))
        stss = mp4_fullbox(
            b"stss",
            0,
            0,
            struct.pack(">I", num_frames) + b"".join(struct.pack(">I", idx + 1) for idx in range(num_frames)),
        )
        stbl = mp4_box(b"stbl", stsd + stts + stss + stsc + stsz + stco)
        vmhd = mp4_fullbox(b"vmhd", 0, 1, b"\x00" * 8)
        url_box = mp4_fullbox(b"url ", 0, 1, b"")
        dref = mp4_fullbox(b"dref", 0, 0, struct.pack(">I", 1) + url_box)
        dinf = mp4_box(b"dinf", dref)
        minf = mp4_box(b"minf", vmhd + dinf + stbl)
        mdhd = mp4_fullbox(
            b"mdhd",
            0,
            0,
            struct.pack(">IIIIHH", 0, 0, timescale, total_dur, 0x55C4, 0),
        )
        hdlr = mp4_fullbox(b"hdlr", 0, 0, struct.pack(">II", 0, 0x76696465) + b"\x00" * 12 + b"VideoHandler\x00")
        mdia = mp4_box(b"mdia", mdhd + hdlr + minf)
        identity_matrix = struct.pack(">9I", 0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000)
        tkhd = mp4_fullbox(
            b"tkhd",
            0,
            3,
            struct.pack(">IIIIIIHH", 0, 0, 1, 0, total_dur, 0, 0, 0)
            + struct.pack(">HH", 0, 0)
            + identity_matrix
            + struct.pack(">II", width << 16, height << 16),
        )
        trak = mp4_box(b"trak", tkhd + mdia)
        mvhd = mp4_fullbox(
            b"mvhd",
            0,
            0,
            struct.pack(">IIIIII", 0, 0, timescale, total_dur, 0x00010000, 0x01000000)
            + b"\x00" * 8
            + identity_matrix
            + b"\x00" * 24
            + struct.pack(">I", 2),
        )
        return mp4_box(b"moov", mvhd + trak)

    moov_placeholder = build_moov(0)
    real_offset = len(ftyp) + len(moov_placeholder) + 8
    moov = build_moov(real_offset)
    mdat = mp4_box(b"mdat", mdat_payload)
    return ftyp + moov + mdat


def avcC_box_wrap(avcc: bytes) -> bytes:
    return avcc


def main() -> None:
    os.makedirs(MEDIA_DIR, exist_ok=True)
    for idx, (img_id, vid_id, c1, c2, c3) in enumerate(THEMES):
        # 3 image tiers: high (~120-200 KB), med (~30-45 KB), low (~4-8 KB)
        for tier, (w, h, lvl) in [
            ("high", (960, 540, 2)),
            ("med", (480, 270, 5)),
            ("low", (192, 108, 9)),
        ]:
            png_bytes = make_png(w, h, c1, c2, c3, idx, compress_level=lvl)
            path = os.path.join(MEDIA_DIR, f"{img_id}-{tier}.png")
            with open(path, "wb") as f:
                f.write(png_bytes)
            print(f"{img_id}-{tier}.png: {len(png_bytes):,} bytes")

        # 2 video tiers: high (256x144, 16 frames @ 4fps = 4s), low (128x80, 12 frames @ 4fps = 3s)
        for tier, (w_mb, h_mb, frames) in [
            ("high", (16, 9, 16)),
            ("low", (8, 5, 12)),
        ]:
            mp4_bytes = make_mp4(w_mb, h_mb, frames, 4, c1, c2, c3, idx)
            path = os.path.join(MEDIA_DIR, f"{vid_id}-{tier}.mp4")
            with open(path, "wb") as f:
                f.write(mp4_bytes)
            print(f"{vid_id}-{tier}.mp4: {len(mp4_bytes):,} bytes")


if __name__ == "__main__":
    main()
