use core::fmt;
use std::ops;

use glam::IVec3;
use mlua::prelude::*;
use rbx_dom_weak::types::Vector3int16 as DomVector3int16;

use lune_utils::TableBuilder;

use crate::datatypes::util::int16_from;
use crate::exports::LuaExportsTable;

use super::super::*;

/**
    An implementation of the [Vector3int16](https://create.roblox.com/docs/reference/engine/datatypes/Vector3int16)
    Roblox datatype, backed by [`glam::IVec3`].

    This implements all documented properties, methods &
    constructors of the Vector3int16 class as of May 2026.
*/
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Vector3int16(pub IVec3);

impl Vector3int16 {
    /// A result back in 16 bits
    fn whole(v: IVec3) -> Self {
        Self(IVec3::new(v.x as i16 as i32, v.y as i16 as i32, v.z as i16 as i32))
    }
}

impl LuaExportsTable for Vector3int16 {
    const EXPORT_NAME: &'static str = "Vector3int16";

    fn create_exports_table(lua: Lua) -> LuaResult<LuaTable> {
        let vector3int16_new = |_: &Lua, (x, y, z): (Option<f64>, Option<f64>, Option<f64>)| {
            Ok(Vector3int16(IVec3 {
                x: int16_from(x)?,
                y: int16_from(y)?,
                z: int16_from(z)?,
            }))
        };

        TableBuilder::new(lua)?
            .with_function("new", vector3int16_new)?
            .build_readonly()
    }
}

impl LuaUserData for Vector3int16 {
    fn add_fields<F: LuaUserDataFields<Self>>(fields: &mut F) {
        fields.add_field_method_get("X", |_, this| Ok(this.0.x));
        fields.add_field_method_get("Y", |_, this| Ok(this.0.y));
        fields.add_field_method_get("Z", |_, this| Ok(this.0.z));
    }

    fn add_methods<M: LuaUserDataMethods<Self>>(methods: &mut M) {
        methods.add_meta_method(LuaMetaMethod::Eq, userdata_impl_eq);
        methods.add_meta_method(LuaMetaMethod::ToString, userdata_impl_to_string);
        methods.add_meta_method(LuaMetaMethod::Unm, userdata_impl_unm);
        methods.add_meta_method(LuaMetaMethod::Add, userdata_impl_add);
        methods.add_meta_method(LuaMetaMethod::Sub, userdata_impl_sub);
        methods.add_meta_function(LuaMetaMethod::Mul, userdata_impl_mul_i32::<Self>);
        methods.add_meta_method(LuaMetaMethod::Div, |lua, this, rhs: LuaValue| {
            // a whole number over 0 would stop the process
            let zero = match &rhs {
                LuaValue::Integer(i) => *i as i32 == 0,
                LuaValue::Number(n) => *n as i32 == 0,
                LuaValue::UserData(ud) => ud
                    .borrow::<Vector3int16>()
                    .is_ok_and(|v| v.0.to_array().contains(&0)),
                _ => false,
            };
            if zero {
                return Err(LuaError::runtime("attempt to divide a Vector3int16 by zero"));
            }
            userdata_impl_div_i32(lua, this, rhs)
        });
    }
}

impl fmt::Display for Vector3int16 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}, {}, {}", self.0.x, self.0.y, self.0.z)
    }
}

impl ops::Neg for Vector3int16 {
    type Output = Self;
    fn neg(self) -> Self::Output {
        Self::whole(IVec3::ZERO.wrapping_sub(self.0))
    }
}

impl ops::Add for Vector3int16 {
    type Output = Self;
    fn add(self, rhs: Self) -> Self::Output {
        Self::whole(self.0.wrapping_add(rhs.0))
    }
}

impl ops::Sub for Vector3int16 {
    type Output = Self;
    fn sub(self, rhs: Self) -> Self::Output {
        Self::whole(self.0.wrapping_sub(rhs.0))
    }
}

impl ops::Mul for Vector3int16 {
    type Output = Vector3int16;
    fn mul(self, rhs: Self) -> Self::Output {
        Self::whole(self.0.wrapping_mul(rhs.0))
    }
}

impl ops::Mul<i32> for Vector3int16 {
    type Output = Vector3int16;
    fn mul(self, rhs: i32) -> Self::Output {
        Self::whole(self.0.wrapping_mul(IVec3::splat(rhs)))
    }
}

impl ops::Div for Vector3int16 {
    type Output = Vector3int16;
    fn div(self, rhs: Self) -> Self::Output {
        // the lowest number over -1 has no whole answer: it goes round
        Self::whole(self.0.wrapping_div(rhs.0))
    }
}

impl ops::Div<i32> for Vector3int16 {
    type Output = Vector3int16;
    fn div(self, rhs: i32) -> Self::Output {
        Self::whole(self.0.wrapping_div(IVec3::splat(rhs)))
    }
}

impl From<DomVector3int16> for Vector3int16 {
    fn from(v: DomVector3int16) -> Self {
        Vector3int16(IVec3 {
            x: v.x.clamp(i16::MIN, i16::MAX) as i32,
            y: v.y.clamp(i16::MIN, i16::MAX) as i32,
            z: v.z.clamp(i16::MIN, i16::MAX) as i32,
        })
    }
}

impl From<Vector3int16> for DomVector3int16 {
    fn from(v: Vector3int16) -> Self {
        DomVector3int16 {
            x: v.0.x.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
            y: v.0.y.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
            z: v.0.z.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
        }
    }
}
