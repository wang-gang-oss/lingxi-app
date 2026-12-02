# -*- coding: utf-8 -*-
"""从 Windows EXE 的内嵌资源里提取图标组，还原成 .ico。

用途：build/icon.ico 是安装包/桌面快捷方式的品牌图标。若该文件丢失，
可从已发布版本的 exe 里把 RT_GROUP_ICON + RT_ICON 提取回来，避免图标回退成默认。

用法：python scripts/extract-exe-icon.py <源exe> <输出.ico>
纯标准库实现，不依赖 pefile / PIL。
"""
import sys
import struct


def u16(d, o):
    return struct.unpack_from('<H', d, o)[0]


def u32(d, o):
    return struct.unpack_from('<I', d, o)[0]


def extract(exe_path, out_path):
    with open(exe_path, 'rb') as f:
        data = f.read()

    e_lfanew = u32(data, 0x3C)
    coff = e_lfanew + 4
    num_sections = u16(data, coff + 2)
    opt_size = u16(data, coff + 16)
    opt = coff + 20
    magic = u16(data, opt)
    dd = opt + (112 if magic == 0x20B else 96)  # PE32+ / PE32 的数据目录起点
    res_rva = u32(data, dd + 2 * 8)              # IMAGE_DIRECTORY_ENTRY_RESOURCE（索引 2，不是 3）

    sections = []
    sec_off = opt + opt_size
    for i in range(num_sections):
        o = sec_off + i * 40
        vaddr, vsize = u32(data, o + 12), u32(data, o + 8)
        rawsize, rawptr = u32(data, o + 16), u32(data, o + 20)
        sections.append((vaddr, vsize, rawptr, rawsize))

    def rva2off(rva):
        for vaddr, vsize, rawptr, rawsize in sections:
            if vaddr <= rva < vaddr + max(vsize, rawsize):
                return rawptr + (rva - vaddr)
        raise ValueError('RVA 不在任何段内: 0x%x' % rva)

    base = rva2off(res_rva)

    def walk(offset):
        count = u16(data, offset + 12) + u16(data, offset + 14)
        out = []
        for i in range(count):
            eo = offset + 16 + i * 8
            name, child = u32(data, eo), u32(data, eo + 4)
            out.append((name, child & 0x7FFFFFFF, bool(child & 0x80000000)))
        return out

    def data_entry(offset):
        de = base + offset
        return u32(data, de), u32(data, de + 4)  # (rva, size)

    types = {name: (child, isdir) for name, child, isdir in walk(base)}
    if 14 not in types:
        raise ValueError('EXE 没有 RT_GROUP_ICON')
    if 3 not in types:
        raise ValueError('EXE 没有 RT_ICON')

    # RT_GROUP_ICON -> name 层 -> language 层 -> 数据（两级目录）
    gchild, gisdir = types[14]
    name_entry = walk(base + gchild)[0]           # name 层（仍是目录）
    nchild, nisdir = name_entry[1], name_entry[2]
    if nisdir:
        lang = walk(base + nchild)[0]             # language 层（数据 entry）
        g_rva, g_size = data_entry(lang[1])
    else:
        g_rva, g_size = data_entry(nchild)
    group = data[rva2off(g_rva):rva2off(g_rva) + g_size]
    count = u16(group, 2)

    icons = []
    for i in range(count):
        e = 6 + i * 14
        w, h = group[e], group[e + 1]
        cc = group[e + 2]
        planes, bits = u16(group, e + 4), u16(group, e + 6)
        size, cid = u32(group, e + 8), u16(group, e + 12)
        icons.append((w, h, cc, planes, bits, size, cid))

    # RT_ICON 下每个 id 的图像数据
    idmap = {}
    ichild, iisdir = types[3]
    if iisdir:
        for name, child, isdir in walk(base + ichild):
            if isdir:
                for _n2, c2, _d2 in walk(base + child):
                    idmap[name] = data_entry(c2)
            else:
                idmap[name] = data_entry(child)

    out = bytearray(struct.pack('<HHH', 0, 1, count))
    img_offset = 6 + count * 16
    blobs = []
    for w, h, cc, planes, bits, size, cid in icons:
        rva, sz = idmap[cid]
        blob = data[rva2off(rva):rva2off(rva) + sz]
        out += struct.pack('<BBBBHHII',
                           w if w < 256 else 0, h if h < 256 else 0,
                           cc, 0, planes, bits, sz, img_offset)
        img_offset += sz
        blobs.append(blob)
    for b in blobs:
        out += b

    with open(out_path, 'wb') as f:
        f.write(out)
    print('提取 %d 个图标 -> %s (%d 字节)' % (count, out_path, len(out)))
    for w, h, cc, planes, bits, size, cid in icons:
        print('  %dx%d  %d bit  %d bytes' % (w or 256, h or 256, bits, size))


if __name__ == '__main__':
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    extract(sys.argv[1], sys.argv[2])
