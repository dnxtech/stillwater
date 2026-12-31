// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Checks a public key half on Pallas, the curve Zcash's shielded spend keys use. BSC has no precompile for it,
/// so this is double-and-add in Jacobian coordinates (curve y^2 = x^3 + 5). It is only run to settle a dispute.
library PallasCheck {
    /// Base field.
    uint256 internal constant P = 0x40000000000000000000000000000000224698fc094cf91b992d30ed00000001;
    /// Scalar field (group order).
    uint256 internal constant Q = 0x40000000000000000000000000000000224698fc0994a8dd8c46eb2100000001;
    /// Zcash's Orchard spend-authorization base point, the same one the helper uses.
    uint256 internal constant GX = 0x375523b328f1d6063b8d187c3e5f445f0c7f0ce37b70a10c8d1a7284b875c963;
    uint256 internal constant GY = 0x1ad0357fdf1a66db7b10bcfcfed624fbdfc914fec005bdd84ce33e817b0c3bc9;

    struct Point {
        uint256 x;
        uint256 y;
        uint256 z; // 0 is the identity
    }

    /// True when [k]G is the affine point (x, y).
    function isMulBase(uint256 k, uint256 x, uint256 y) internal pure returns (bool) {
        Point memory r = mulBase(k % Q);
        if (r.z == 0 || x >= P || y >= P) return false;
        uint256 zz = mulmod(r.z, r.z, P);
        return r.x == mulmod(x, zz, P) && r.y == mulmod(y, mulmod(zz, r.z, P), P);
    }

    function mulBase(uint256 k) internal pure returns (Point memory r) {
        unchecked {
            for (uint256 bit = 255; bit > 0; --bit) {
                _double(r);
                if ((k >> (bit - 1)) & 1 == 1) _addBase(r);
            }
        }
    }

    function _double(Point memory r) private pure {
        if (r.z == 0) return;
        uint256 a = mulmod(r.x, r.x, P);
        uint256 b = mulmod(r.y, r.y, P);
        uint256 c = mulmod(b, b, P);
        uint256 t = addmod(r.x, b, P);
        uint256 d = addmod(mulmod(t, t, P), P - addmod(a, c, P), P);
        d = addmod(d, d, P);
        uint256 e = mulmod(a, 3, P);
        uint256 x3 = addmod(mulmod(e, e, P), P - addmod(d, d, P), P);
        r.z = mulmod(addmod(r.y, r.y, P), r.z, P);
        r.y = addmod(mulmod(e, addmod(d, P - x3, P), P), P - mulmod(c, 8, P), P);
        r.x = x3;
    }

    function _addBase(Point memory r) private pure {
        if (r.z == 0) {
            (r.x, r.y, r.z) = (GX, GY, 1);
            return;
        }
        uint256 zz = mulmod(r.z, r.z, P);
        uint256 h = addmod(mulmod(GX, zz, P), P - r.x, P);
        uint256 s = addmod(mulmod(GY, mulmod(r.z, zz, P), P), P - r.y, P);
        if (h == 0) {
            if (s == 0) _double(r);
            else r.z = 0;
            return;
        }
        uint256 hh = mulmod(h, h, P);
        uint256 hhh = mulmod(h, hh, P);
        uint256 v = mulmod(r.x, hh, P);
        uint256 x3 = addmod(mulmod(s, s, P), P - addmod(hhh, addmod(v, v, P), P), P);
        r.y = addmod(mulmod(s, addmod(v, P - x3, P), P), P - mulmod(r.y, hhh, P), P);
        r.x = x3;
        r.z = mulmod(r.z, h, P);
    }
}
