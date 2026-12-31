try{var t=localStorage.getItem("theme")||"dark";if(t=="auto")t=matchMedia("(prefers-color-scheme: light)").matches?"light":"dark";document.documentElement.setAttribute("data-theme",t)}catch(e){}
