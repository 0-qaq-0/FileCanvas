using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

// Windows-only helper. Invoked by the Electron main process; never falls back to a pathname unlink.
public static class GuardedRemove {
    const uint Read = 0x80000000, Delete = 0x10000, ReadAttr = 0x80, ShareRead = 1, ShareWrite = 2;
    const uint DirectoryAttribute = 0x10, ReparseAttribute = 0x400, OpenReparse = 0x00200000, BackupSemantics = 0x02000000;
    [StructLayout(LayoutKind.Sequential)] struct Info {public uint Attributes, CLo, CHi, ALo, AHi, MLo, MHi, Volume, SizeHi, SizeLo, Links, IdHi, IdLo;}
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string name,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle h,out Info info);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle h,int infoClass,out uint flags,uint size);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle h,int infoClass,ref int info,uint size);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle,StringBuilder name,uint length,uint flags);
    static ulong Combine(uint hi,uint lo) {return ((ulong)hi<<32)|lo;}
    static Info Get(SafeFileHandle h) {Info i;if(!GetFileInformationByHandle(h,out i)) throw new Win32Exception(Marshal.GetLastWin32Error());return i;}
    static string Extended(string p) {return @"\\?\"+p;}
    static string Canonical(string name) {
        // Prototype deliberately restricts paths to ordinary absolute drive paths.
        if(name.Length<3 || !Char.IsLetter(name[0]) || name[1]!=':' || name[2]!='\\' || name.IndexOf(':',2)>=0)
            throw new IOException("non-local/alternate-stream path");
        string full=Path.GetFullPath(name);
        if(!String.Equals(full.TrimEnd('\\'),name.TrimEnd('\\'),StringComparison.OrdinalIgnoreCase))
            throw new IOException("non-canonical path");
        return full;
    }
    static void Within(string root,string p) {
        if(!p.StartsWith(root.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase))throw new IOException("outside authorized root");
    }
    static SafeFileHandle Open(string path,uint access,bool dir,uint share=ShareRead) {
        var h=CreateFileW(Extended(path),access,share,IntPtr.Zero,3,OpenReparse|(dir?BackupSemantics:0),IntPtr.Zero);
        if(h.IsInvalid)throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            Info i=Get(h);
            if((i.Attributes&ReparseAttribute)!=0 || ((i.Attributes&DirectoryAttribute)!=0)!=dir)
                throw new IOException("unexpected reparse point or object type");
            if (dir) {
                uint flags;
                // FileCaseSensitiveInfo = 23. Case-folded containment is not safe for such directories.
                if (!GetFileInformationByHandleEx(h,23,out flags,4) || flags!=0)
                    throw new IOException("case-sensitive directory or unsupported case-sensitivity query");
            }
            StringBuilder name=new StringBuilder(32768);
            uint count=GetFinalPathNameByHandleW(h,name,(uint)name.Capacity,0);
            if(count==0 || count>=name.Capacity || !String.Equals(name.ToString().TrimEnd('\\'),Extended(path).TrimEnd('\\'),StringComparison.OrdinalIgnoreCase))
                throw new IOException("unexpected resolved handle path");
            return h;
        } catch {h.Dispose();throw;}
    }
    static void LockParents(string file,Dictionary<string,SafeFileHandle> held,uint share=ShareRead,bool allowMissing=false) {
        string p=Path.GetDirectoryName(file);
        var todo=new List<string>();
        while(p!=null && !held.ContainsKey(p)){todo.Add(p);p=Path.GetDirectoryName(p);}
        for(int i=todo.Count-1;i>=0;i--) {
            try { held.Add(todo[i],Open(todo[i],Read,true,share)); }
            catch (Win32Exception e) {
                // A planned destination may not exist yet; all existing ancestors must pass.
                if(allowMissing && (e.NativeErrorCode==2 || e.NativeErrorCode==3))return;
                throw;
            }
        }
    }
    static string Identity(Info i) {return i.Volume.ToString(CultureInfo.InvariantCulture)+":"+Combine(i.IdHi,i.IdLo).ToString(CultureInfo.InvariantCulture);}
    static void AssertExpected(Info i,string id,string size,string modified) {
        if(Combine(i.IdHi,i.IdLo)==0 || Identity(i)!=id || i.Links<2)
            throw new IOException("unexpected file identity or link count");
        if(size!="" && Combine(i.SizeHi,i.SizeLo).ToString(CultureInfo.InvariantCulture)!=size)
            throw new IOException("file size changed");
        if(modified!="") {
            long ns=checked(((long)Combine(i.MHi,i.MLo)-116444736000000000L)*100L);
            if(ns.ToString(CultureInfo.InvariantCulture)!=modified)throw new IOException("file modified");
        }
    }
    static void AssertAuthorized(Dictionary<string,SafeFileHandle> dirs,Dictionary<string,SafeFileHandle> authorized) {
        foreach(var saved in authorized) {
            SafeFileHandle held;
            if(!dirs.TryGetValue(saved.Key,out held) || Identity(Get(held))!=Identity(Get(saved.Value)))
                throw new IOException("authorized ancestor identity changed");
        }
    }
    static void CheckDirectory(string root,string dir,Dictionary<string,SafeFileHandle> authorized) {
        dir=Canonical(dir);
        if(!String.Equals(root.TrimEnd('\\'),dir.TrimEnd('\\'),StringComparison.OrdinalIgnoreCase))Within(root,dir);
        var dirs=new Dictionary<string,SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
        try {
            LockParents(Path.Combine(dir,"verification-placeholder"),dirs,ShareRead,true);
            AssertAuthorized(dirs,authorized);
        }finally{foreach(var entry in dirs)entry.Value.Dispose();}
    }
    static void Remove(string root,string source,string survivor,string id,string size,string modified,string hash,Dictionary<string,SafeFileHandle> authorized) {
        root=Canonical(root);source=Canonical(source);survivor=Canonical(survivor);
        Within(root,source);Within(root,survivor);
        if(String.Equals(source,survivor,StringComparison.OrdinalIgnoreCase))throw new IOException("same path");
        if(new DriveInfo(Path.GetPathRoot(root)).DriveFormat!="NTFS")throw new IOException("only NTFS is supported");
        // Take stricter directory locks during the actual deletion; the persistent root locks allow normal child creation between requests.
        var dirs=new Dictionary<string,SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
        try {
            LockParents(source,dirs); LockParents(survivor,dirs);
            AssertAuthorized(dirs,authorized);
            using(var keep=Open(survivor,Read,false)) {
                AssertExpected(Get(keep),id,size,modified);
                using(var remove=Open(source,Delete|ReadAttr,false)) {
                    AssertExpected(Get(remove),id,size,modified);
                    if(size=="" || modified=="") {
                        using(var stream=new FileStream(keep,FileAccess.Read,65536,false))
                        using(var sha=SHA256.Create()) {
                            string digest=BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
                            if(digest!=hash)throw new IOException("legacy file hash changed");
                            // Keep remains owned by stream until the handle operation completes.
                            Mark(remove);
                            remove.Dispose(); // Close source while survivor remains locked.
                        }
                    } else Mark(remove);
                }
            }
        }finally{foreach(var entry in dirs)entry.Value.Dispose();}
    }
    static void Mark(SafeFileHandle h) {
        int yes=1;
        if(!SetFileInformationByHandle(h,4,ref yes,4))throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    static string Decode(string value) {return new UTF8Encoding(false,true).GetString(Convert.FromBase64String(value));}
    public static int Main(string[] args) {
        try {
            if(args.Length!=1 || args[0]!="--worker")throw new IOException("invalid invocation");
            Console.InputEncoding=Encoding.UTF8;Console.OutputEncoding=new UTF8Encoding(false);
            string init=Console.ReadLine();
            if(init==null || init.Length>65536 || !init.StartsWith("FC1\t"))throw new IOException("invalid initialization");
            string root=Canonical(Decode(init.Substring(4)));
            if(new DriveInfo(Path.GetPathRoot(root)).DriveFormat!="NTFS")throw new IOException("only NTFS supported");
            // Reject a missing/reparse-point root before a plan can be confirmed.
            var authorized = new Dictionary<string, SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
            try {
            // Keep the authorized root and all ancestors locked until the session exits.
            LockParents(Path.Combine(root, "verification-placeholder"), authorized, ShareRead|ShareWrite);
            string rootKey=Path.GetDirectoryName(Path.Combine(root,"verification-placeholder"));
            Console.WriteLine("READY\t"+Identity(Get(authorized[rootKey])));
            string line;long sequence=1;
            while((line=Console.ReadLine())!=null) {
                if(line.Length>262144)throw new IOException("oversized request");
                string[] fields=line.Split('\t');
                if((fields.Length!=7 && !(fields.Length==3 && fields[1]=="CHECK")) || fields[0]!=sequence.ToString(CultureInfo.InvariantCulture))throw new IOException("out-of-order request");
                try {
                    if(fields.Length==3)CheckDirectory(root,Decode(fields[2]),authorized);
                    else Remove(root,Decode(fields[1]),Decode(fields[2]),Decode(fields[3]),Decode(fields[4]),Decode(fields[5]),Decode(fields[6]),authorized);
                    Console.WriteLine(fields[0]+"\tOK");
                }catch(Exception e){
                    var native=e as Win32Exception;
                    Console.WriteLine(fields[0]+"\tERR\t"+(native==null?"0":native.NativeErrorCode.ToString(CultureInfo.InvariantCulture))+"\t"+Convert.ToBase64String(Encoding.UTF8.GetBytes(e.Message)));
                }
                sequence++;
            }
            return 0;
            } finally { foreach (var directory in authorized.Values) directory.Dispose(); }
        }catch(Exception e){Console.Error.WriteLine(e.Message);return 1;}
    }
}
