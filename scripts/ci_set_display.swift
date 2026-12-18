import CoreGraphics
let id = CGMainDisplayID()
let opts = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
let modes = CGDisplayCopyAllDisplayModes(id, opts) as! [CGDisplayMode]
print("modes:", Set(modes.map { "\($0.width)x\($0.height)" }).sorted())
let fits = modes.filter { $0.width <= 2560 && $0.height <= 1600 }
if let want = fits.max(by: { $0.width * $0.height < $1.width * $1.height }) {
    var cfg: CGDisplayConfigRef?
    CGBeginDisplayConfiguration(&cfg)
    CGConfigureDisplayWithDisplayMode(cfg, id, want, nil)
    let err = CGCompleteDisplayConfiguration(cfg, .permanently)
    print("set", want.width, want.height, "->", err.rawValue)
}
