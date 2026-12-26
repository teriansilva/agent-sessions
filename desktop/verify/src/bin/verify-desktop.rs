//! Independently verify the three publishable files before switching latest.json.
fn main(){
    let args:Vec<_>=std::env::args().skip(1).collect();
    if args.len()!=2 {eprintln!("Usage: verify-desktop VERSION DIRECTORY"); std::process::exit(2)}
    let dir=std::path::Path::new(&args[1]);
    for name in ["BattleLabApp.exe","BattleLab.tar.gz","BattleLabSetup.exe"] {
        let data=std::fs::read(dir.join(name)).expect("missing artifact");
        let sig=std::fs::read_to_string(dir.join(format!("{name}.sig"))).expect("missing signature");
        if let Err(reason)=battlelab_verify::verify(battlelab_verify::PUBLIC_KEY,&sig,&data,name,&args[0],None) {
            eprintln!("{name} refused: {reason}");
            std::process::exit(1)
        }
    }
}
