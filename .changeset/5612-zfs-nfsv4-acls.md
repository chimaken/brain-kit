---
"@schlessera/brain-host-runtime": patch
---

A ZFS dataset now counts as a filesystem whose kernel enforces mode bits only where the super options of the mount that holds the directory name exactly one ACL type, POSIX or none (`posixacl` or `noacl`). That mount is the one the mount table's mount and parent ids lead to, and it must carry the directory's own device; a FUSE mount's `default_permissions` is read from it too, so a mount hidden under another no longer decides. A dataset with NFSv4 ACLs (`nfs4acl`), whose entries the POSIX ACL read sees as no ACL, one whose ACL type is unknown or names more than one type, or a directory whose mount the table does not determine, is treated like any other uncredited filesystem: a directory the separate worker identity may not search there no longer counts as a barrier, so a launch whose bind holds a Google home behind it refuses (`unverified_barrier`), and the server masks such a home at boot where that is safe.
