pub mod generic;
pub mod lan_discovery;
pub mod minecraft;
pub mod network_probe;
pub mod palworld;
pub mod steam;

pub use generic::GenericAdapter;
pub use lan_discovery::*;
pub use minecraft::*;
pub use network_probe::*;
pub use palworld::PalworldAdapter;
pub use steam::*;

use gsm_core::GameAdapter;
use std::sync::Arc;

pub fn create_default_adapters() -> Vec<Arc<dyn GameAdapter>> {
    vec![
        Arc::new(MinecraftAdapter),
        Arc::new(PalworldAdapter),
        Arc::new(TerrariaAdapter::new()),
        Arc::new(ValheimAdapter::new()),
        Arc::new(SatisfactoryAdapter::new()),
        Arc::new(SevenDaysAdapter::new()),
        Arc::new(FactorioAdapter::new()),
        Arc::new(GenericAdapter),
    ]
}
