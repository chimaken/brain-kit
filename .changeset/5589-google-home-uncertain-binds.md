---
"@schlessera/brain-host-runtime": patch
---

A bind whose source the launcher cannot look at, for any reason but a missing source, now refuses the launch when its path holds a Google home, optional or not, instead of being left unmasked; so does any bind that holds a home the launcher can no longer look at. A directory now counts as a barrier that keeps a home out of the separate worker identity's reach only on a filesystem whose kernel enforces POSIX mode bits and ACLs itself (ext2, ext3, ext4, XFS, Btrfs, tmpfs, F2FS and overlayfs); on FUSE, NFS, CIFS, 9p or a filesystem whose type is unknown or cannot be read, the home's mask is laid.
