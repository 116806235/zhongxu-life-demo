(async function(){
  try{
    var files=["./assets/miniprogram-bundle-4.6.71.part1.b64","./assets/miniprogram-bundle-4.6.71.part2.b64","./assets/miniprogram-bundle-4.6.71.part3.b64","./assets/miniprogram-bundle-4.6.71.part4.b64","./assets/miniprogram-bundle-4.6.71.part5.b64"];
    var pieces=await Promise.all(files.map(function(file){
      return fetch(file,{cache:"no-store"}).then(function(response){
        if(!response.ok)throw new Error(file+" "+response.status);
        return response.text();
      });
    }));
    var binary=atob(pieces.join(""));
    var bytes=new Uint8Array(binary.length);
    for(var i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
    var source=new TextDecoder("utf-8").decode(bytes);
    (0,eval)(source);
    var runtimeResponse=await fetch("./assets/miniprogram-runtime-4.6.71.js",{cache:"no-store"});
    if(!runtimeResponse.ok)throw new Error("runtime "+runtimeResponse.status);
    (0,eval)(await runtimeResponse.text());
  }catch(error){
    var note=document.getElementById("zx-boot-note");
    if(note)note.textContent="启动失败，请刷新重试";
    console.error("ZX_BOOT_FAILED",error);
  }
})();