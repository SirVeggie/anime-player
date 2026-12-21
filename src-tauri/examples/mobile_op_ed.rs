// Fixed-purpose worker launched by the private Android feed. No GUI is required.
fn main() -> Result<(), String> {
    let id = std::env::args().nth(1).and_then(|v| v.parse::<i64>().ok())
        .filter(|id| *id > 0).ok_or("Expected a series ID")?;
    anime_player_lib::detect_mobile_series(id)
}
