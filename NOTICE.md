# Acknowledgements

The page speaks the standard mcumgr SMP protocol; the protocol design is documented by
Zephyr/Apache Mynewt (mcumgr). The overall approach (Web Bluetooth SMP upload with
fragmentation and image test/confirm/erase/reset) was informed by
[boogie/mcumgr-web](https://github.com/boogie/mcumgr-web) (MIT, © 2022 Andras Barthazi).
No code was copied from it; the CBOR, SMP framing, MCUboot parsing and upload logic here are
independent implementations written for the Affixos firmware.

[swkim01/web-ble-dfu](https://github.com/swkim01/web-ble-dfu) targets Nordic's legacy/secure
DFU protocol, which this firmware does not use, so it is not a dependency.
